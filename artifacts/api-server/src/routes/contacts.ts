import { Router } from "express";
import { cachedValue, invalidatePerformanceCache } from "../lib/performanceCache";
import mongoose from "mongoose";
import { ContactModel } from "../models/Contact";
import { GroupModel } from "../models/Group";
import { TagModel } from "../models/Tag";
import { MessageModel } from "../models/Message";
import { CampaignRecipientModel } from "../models/CampaignRecipient";
import { authenticate, type AuthRequest } from "../middlewares/authenticate";
import { logger } from "../lib/logger";
import { enrollNewContactsInTriggerCampaigns } from "../lib/triggerEnrollment";
import { emitContactCreatedEvents, emitContactCreatedEvent } from "../lib/clientWebhooks";
import { normalizeContactPhone, sameContactPhone, tryNormalizeContactPhone } from "../lib/contactPhone";

const router = Router();
router.use("/contacts", authenticate);
router.use("/contacts", (req: AuthRequest, res, next) => {
  if (req.method !== "GET") res.once("finish", () => {
    if (res.statusCode < 400 && req.user) {
      invalidatePerformanceCache(`contacts-total:${req.user.userId}`);
      invalidatePerformanceCache(`contacts-countries:${req.user.userId}`);
      invalidatePerformanceCache(`dashboard:${req.user.userId}`);
    }
  });
  next();
});

const KNOWN_COUNTRY_CODES = [
  "1", "7", "20", "27", "31", "33", "34", "39", "41", "44", "49",
  "52", "55", "60", "61", "64", "65", "81", "82", "86", "90", "91",
  "92", "94", "234", "254", "880", "966", "971", "974", "977",
];
const SORTED_COUNTRY_CODES = [...KNOWN_COUNTRY_CODES].sort((a, b) => b.length - a.length);

function countryCodeFromPhone(phone: string) {
  const digits = phone.replace(/\D/g, "");
  return SORTED_COUNTRY_CODES.find(code => digits.startsWith(code)) ?? "UNKNOWN";
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

type ContactGroupView = { id: string; name: string };
type ContactTagView = { id: string; name: string; color: string };

function contactReferenceId(value: unknown): string {
  if (value instanceof mongoose.Types.ObjectId) return value.toHexString();
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";

  const reference = value as { _id?: unknown; id?: unknown };
  const id = reference._id ?? reference.id;
  if (id instanceof mongoose.Types.ObjectId) return id.toHexString();
  return typeof id === "string" || typeof id === "number" ? String(id) : "";
}

function serializeContactGroup(value: unknown): ContactGroupView | null {
  const id = contactReferenceId(value);
  if (!id) return null;
  const reference = value as { name?: unknown };
  return { id, name: typeof reference.name === "string" ? reference.name : "" };
}

function serializeContactTag(value: unknown): ContactTagView | null {
  const id = contactReferenceId(value);
  if (!id) return null;
  const reference = value as { name?: unknown; color?: unknown };
  return {
    id,
    name: typeof reference.name === "string" ? reference.name : "",
    color: typeof reference.color === "string" ? reference.color : "#22c55e",
  };
}

function serializeContactGroups(value: unknown, legacyGroup?: unknown): ContactGroupView[] {
  const groupIds = Array.isArray(value) ? value : [];
  const assignedGroups = groupIds.length ? groupIds : legacyGroup ? [legacyGroup] : [];
  return assignedGroups
    .map(serializeContactGroup)
    .filter((group): group is ContactGroupView => group !== null);
}

async function getLiveChatStateContactIds(userId: string, chatState: string) {
  const userObjectId = new mongoose.Types.ObjectId(userId);
  const [contactStates, latestRows] = await Promise.all([
    ContactModel.find({ userId }).select("_id chatState").lean(),
    MessageModel.aggregate([
      { $match: { userId: userObjectId } },
      { $sort: { createdAt: -1, _id: -1 } },
      { $group: { _id: "$contactId", lastDirection: { $first: "$direction" } } },
    ]),
  ]);

  const latestDirectionByContact = new Map(
    latestRows.map(row => [String(row._id), String(row.lastDirection ?? "")]),
  );
  const closedIds = new Set(
    contactStates
      .filter(contact => contact.chatState === "CLOSED")
      .map(contact => String(contact._id)),
  );

  return contactStates
    .map(contact => String(contact._id))
    .filter(id => {
      if (chatState === "CLOSED") return closedIds.has(id);
      if (chatState === "NEEDS_REPLY" || chatState === "REQ") {
        return latestDirectionByContact.get(id) === "INBOUND" && !closedIds.has(id);
      }
      if (chatState === "OPEN" || chatState === "ACTIVE") {
        return latestDirectionByContact.has(id) &&
          latestDirectionByContact.get(id) !== "INBOUND" &&
          !closedIds.has(id);
      }
      if (chatState === "NO_CHAT" || chatState === "DOR") {
        return !latestDirectionByContact.has(id) && !closedIds.has(id);
      }
      return true;
    });
}

// ── Helper: build a populated contact response object ─────────────────────────
async function populateContact(doc: InstanceType<typeof ContactModel>) {
  const groups = serializeContactGroups(
    (doc as unknown as { groupIds?: unknown[] }).groupIds,
    doc.groupId,
  );
  return {
    id: doc._id,
    name: doc.name,
    phone: doc.phone,
    email: doc.email,
    attributes: (doc as unknown as { attributes?: Record<string, unknown> }).attributes ?? {},
    status: doc.status,
    lastContactedAt: doc.lastContactedAt ?? null,
    createdAt: doc.createdAt,
    tags: (doc.tags ?? [])
      .map(serializeContactTag)
      .filter((tag): tag is ContactTagView => tag !== null),
    groupId: serializeContactGroup(doc.groupId),
    groupIds: groups,
    group: serializeContactGroup(doc.groupId) ?? groups[0] ?? null,
  };
}

// GET /api/contacts
router.get("/contacts", async (req: AuthRequest, res) => {
  try {
    const {
      search = "",
      groupId = "",
      tagId = "",
      country = "",
      status = "",
      chatState = "",
      page = "1",
      limit = "50",
    } = req.query as Record<string, string>;
    const filter: Record<string, unknown> = { userId: req.user!.userId };
    const andFilters: Record<string, unknown>[] = [];

    if (search) {
      const safeSearch = escapeRegex(search);
      andFilters.push({ $or: [
        { name: { $regex: safeSearch, $options: "i" } },
        { phone: { $regex: safeSearch, $options: "i" } },
      ] });
    }
    if (groupId) {
      andFilters.push({ $or: [{ groupId }, { groupIds: groupId }] });
    }
    if (tagId) filter["tags"] = tagId;
    if (country) {
      const countryCode = country.replace(/\D/g, "");
      if (country === "UNKNOWN") {
        filter["$expr"] = {
          $not: {
            $regexMatch: {
              input: { $regexReplace: { input: { $ifNull: ["$phone", ""] }, regex: "[^0-9]", replacement: "" } },
              regex: `^(?:${KNOWN_COUNTRY_CODES.join("|")})`,
            },
          },
        };
      } else if (countryCode) {
        filter["$expr"] = {
          $regexMatch: {
            input: { $regexReplace: { input: { $ifNull: ["$phone", ""] }, regex: "[^0-9]", replacement: "" } },
            regex: `^${escapeRegex(countryCode)}`,
          },
        };
      }
    }
    if (andFilters.length > 0) filter["$and"] = andFilters;
    if (status) filter["status"] = status;
    if (chatState) {
      const liveStateIds = await getLiveChatStateContactIds(req.user!.userId, chatState);
      filter["_id"] = { $in: liveStateIds };
    }

    const pageNum = Math.max(1, Number(page));
    const limitNum = Math.min(500, Math.max(1, Number(limit)));
    const skip = (pageNum - 1) * limitNum;

    const [contacts, total] = await Promise.all([
      ContactModel.find(filter)
        .populate("tags", "name color")
        .populate("groupId", "name")
        .populate({ path: "groupIds", select: "name", strictPopulate: false })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      Object.keys(filter).length === 1
        ? cachedValue(`contacts-total:${req.user!.userId}`, 60_000, () => ContactModel.countDocuments(filter).exec())
        : ContactModel.countDocuments(filter),
    ]);
    const contactIds = contacts.map((contact) => contact._id);
    const [latestRows, unreadRows] = await Promise.all([
      MessageModel.aggregate([
        {
          $match: {
            userId: new mongoose.Types.ObjectId(req.user!.userId),
            contactId: { $in: contactIds },
          },
        },
        { $sort: { createdAt: -1, _id: -1 } },
        {
          $group: {
            _id: "$contactId",
            lastMessageAt: { $first: "$createdAt" },
            lastMessageDirection: { $first: "$direction" },
          },
        },
      ]),
      MessageModel.aggregate([
        {
          $match: {
            userId: new mongoose.Types.ObjectId(req.user!.userId),
            contactId: { $in: contactIds },
            direction: "INBOUND",
          },
        },
        {
          $lookup: {
            from: "contacts",
            localField: "contactId",
            foreignField: "_id",
            as: "contact",
          },
        },
        { $unwind: "$contact" },
        {
          $match: {
            $expr: {
              $gt: ["$createdAt", { $ifNull: ["$contact.lastReadAt", new Date(0)] }],
            },
          },
        },
        { $group: { _id: "$contactId", unread: { $sum: 1 } } },
      ]),
    ]);
    const campaignRows = contactIds.length > 0
      ? await CampaignRecipientModel.aggregate<{
          _id: mongoose.Types.ObjectId;
          contactId: mongoose.Types.ObjectId;
          status: string;
          enrolledAt?: Date;
          campaign: { _id: mongoose.Types.ObjectId; name: string; status: string };
        }>([
          {
            $match: {
              userId: new mongoose.Types.ObjectId(req.user!.userId),
              contactId: { $in: contactIds },
            },
          },
          {
            $lookup: {
              from: "campaigns",
              let: { campaignId: "$campaignId", ownerId: "$userId" },
              pipeline: [
                {
                  $match: {
                    $expr: {
                      $and: [
                        { $eq: ["$_id", "$$campaignId"] },
                        { $eq: ["$userId", "$$ownerId"] },
                      ],
                    },
                  },
                },
                { $project: { _id: 1, name: 1, status: 1 } },
              ],
              as: "campaign",
            },
          },
          { $unwind: "$campaign" },
          {
            $match: {
              $or: [
                { "campaign.status": "SENDING" },
                { status: { $in: ["ACTIVE", "WAITING"] } },
              ],
            },
          },
          { $sort: { enrolledAt: -1, _id: -1 } },
        ])
      : [];
    const latestDirectionByContact = new Map(
      latestRows.map(row => [String(row._id), String(row.lastMessageDirection ?? "")]),
    );
    const unreadByContact = new Map(
      unreadRows.map(row => [String(row._id), Number(row.unread ?? 0)]),
    );
    const campaignsByContact = new Map<string, Array<{
      id: string;
      name: string;
      status: string;
      recipientStatus: string;
    }>>();
    for (const row of campaignRows) {
      const key = String(row.contactId);
      const campaigns = campaignsByContact.get(key) ?? [];
      campaigns.push({
        id: String(row.campaign._id),
        name: row.campaign.name,
        status: row.campaign.status,
        recipientStatus: row.status,
      });
      campaignsByContact.set(key, campaigns);
    }

    res.json({
      contacts: contacts.map((c) => {
        const groups = serializeContactGroups(
          (c as unknown as { groupIds?: unknown[] }).groupIds,
          c.groupId,
        );
        return {
          id: c._id,
          name: c.name,
          phone: c.phone,
          email: c.email ?? null,
          attributes: (c as unknown as { attributes?: Record<string, unknown> }).attributes ?? {},
          status: c.status,
          chatState: (c as Record<string, unknown>).chatState ?? "DOR",
          hasConversation: latestDirectionByContact.has(String(c._id)),
          lastMessageDirection: latestDirectionByContact.get(String(c._id)) ?? null,
          needsReply:
            latestDirectionByContact.get(String(c._id)) === "INBOUND" &&
            (c as Record<string, unknown>).chatState !== "CLOSED",
          unreadMessages: unreadByContact.get(String(c._id)) ?? 0,
          lastContactedAt: c.lastContactedAt ?? null,
          createdAt: c.createdAt,
          tags: (c.tags ?? [])
            .map(serializeContactTag)
            .filter((tag): tag is ContactTagView => tag !== null),
          group: serializeContactGroup(c.groupId) ?? groups[0] ?? null,
          groups,
          campaigns: campaignsByContact.get(String(c._id)) ?? [],
        };
      }),
      total,
      page: pageNum,
      pages: Math.ceil(total / limitNum),
    });
  } catch (error) {
    logger.error({ err: error }, "Contact list failed");
    res.status(500).json({ error: "Internal server error" });
  }
});

// GET /api/contacts/countries — only country codes represented in this workspace
router.get("/contacts/countries", async (req: AuthRequest, res) => {
  try {
    const countries = await cachedValue(`contacts-countries:${req.user!.userId}`, 600_000, async () => {
    const contacts = await ContactModel.find({ userId: req.user!.userId }).select("phone").lean();
    const counts = new Map<string, number>();
    for (const contact of contacts) {
      const code = countryCodeFromPhone(contact.phone);
      counts.set(code, (counts.get(code) ?? 0) + 1);
    }
    return [...counts.entries()].map(([code, count]) => ({ code, count }));
    });
    res.json({ countries });
  } catch (error) {
    logger.error({ err: error }, "Country filter options failed");
    res.status(500).json({ error: "Internal server error" });
  }
});

// POST /api/contacts
router.post("/contacts", async (req: AuthRequest, res) => {
  try {
    const { name, phone, email, tags, groupId } = req.body as {
      name?: string; phone?: string; email?: string; tags?: string[]; groupId?: string;
    };

    if (!phone?.trim()) {
      res.status(400).json({ error: "phone is required" });
      return;
    }

    // Validate groupId belongs to this user
    if (groupId) {
      const group = await GroupModel.findOne({ _id: groupId, userId: req.user!.userId });
      if (!group) { res.status(400).json({ error: "Invalid group" }); return; }
    }
    const tagIds = [...new Set(tags ?? [])];
    if (tagIds.length > 0) {
      const validTags = await TagModel.find({
        _id: { $in: tagIds },
        userId: req.user!.userId,
      }).select("_id").lean();
      if (validTags.length !== tagIds.length) {
        res.status(400).json({ error: "Invalid tag selection" });
        return;
      }
    }

    let normalizedPhone: string;
    try {
      normalizedPhone = normalizeContactPhone(phone);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Invalid phone number" });
      return;
    }

    const existingContact = (await ContactModel.find({ userId: req.user!.userId }).select("_id phone").lean())
      .find((candidate) => sameContactPhone(candidate.phone, normalizedPhone));
    if (existingContact) {
      res.status(409).json({ error: "A contact with this phone number already exists" });
      return;
    }

    const contact = await ContactModel.create({
      userId: req.user!.userId,
      name: name?.trim() || "NA",
      phone: normalizedPhone,
      email: email?.trim(),
      tags: tagIds,
      groupId: groupId || undefined,
      groupIds: groupId ? [groupId] : [],
    });
    await enrollNewContactsInTriggerCampaigns(req.user!.userId, [contact._id]);
    void emitContactCreatedEvent(req.user!.userId, contact._id);

    const populated = await ContactModel.findById(contact._id)
      .populate("tags", "name color")
      .populate("groupId", "name");

    res.status(201).json({
      contact: {
        id: populated!._id,
        name: populated!.name,
        phone: populated!.phone,
        email: populated!.email ?? null,
        status: populated!.status,
        tags: populated!.tags,
        group: populated!.groupId ?? null,
        createdAt: populated!.createdAt,
      },
    });
  } catch (err: unknown) {
    if ((err as { code?: number }).code === 11000) {
      res.status(409).json({ error: "A contact with this phone number already exists" });
    } else {
      res.status(500).json({ error: "Internal server error" });
    }
  }
});

// PUT /api/contacts/:id
router.put("/contacts/:id", async (req: AuthRequest, res) => {
  try {
    const { name, phone, email, attributes, tags, groupId, groupIds, status, chatState } = req.body as {
      name?: string; phone?: string; email?: string; tags?: string[];
      attributes?: Record<string, unknown>;
      groupId?: string | null; groupIds?: string[]; status?: string; chatState?: string;
    };

    const contact = await ContactModel.findOne({ _id: req.params["id"], userId: req.user!.userId });
    if (!contact) { res.status(404).json({ error: "Contact not found" }); return; }

    if (name !== undefined) contact.name = name.trim() || "NA";
    if (phone?.trim()) {
      const normalizedPhone = tryNormalizeContactPhone(phone);
      if (!normalizedPhone) {
        res.status(400).json({ error: "Phone number must include a country code and contain 7 to 15 digits" });
        return;
      }
      contact.phone = normalizedPhone;
    }
    if (email !== undefined) contact.email = email?.trim();
    if (attributes !== undefined) {
      contact.set("attributes", attributes);
      contact.markModified("attributes");
    }
    if (tags !== undefined) {
      const tagIds = [...new Set(tags)];
      const validTags = await TagModel.find({
        _id: { $in: tagIds },
        userId: req.user!.userId,
      }).select("_id").lean();
      if (validTags.length !== tagIds.length) {
        res.status(400).json({ error: "Invalid tag selection" });
        return;
      }
      contact.tags = tagIds as unknown as typeof contact.tags;
    }
    if (groupIds !== undefined) {
      const validGroups = await GroupModel.find({
        _id: { $in: groupIds },
        userId: req.user!.userId,
      }).select('_id');
      if (validGroups.length !== groupIds.length) {
        return res.status(400).json({ error: "Invalid group selection" });
      }
      (contact as unknown as { groupIds: unknown[] }).groupIds = groupIds as unknown[];
      contact.groupId = (groupIds[0] || undefined) as unknown as typeof contact.groupId;
    } else if (groupId !== undefined) {
      if (groupId) {
        const validGroup = await GroupModel.findOne({ _id: groupId, userId: req.user!.userId }).select("_id").lean();
        if (!validGroup) {
          res.status(400).json({ error: "Invalid group selection" });
          return;
        }
      }
      contact.groupId = (groupId || undefined) as unknown as typeof contact.groupId;
      (contact as unknown as { groupIds: unknown[] }).groupIds = groupId ? [groupId] : [];
    }
    if (status) contact.status = status as "active" | "blocked" | "unsubscribed";
    if (chatState) (contact as unknown as Record<string, unknown>).chatState = chatState;

    await contact.save();

    const populated = await ContactModel.findById(contact._id)
      .populate("tags", "name color")
      .populate("groupId", "name")
      .populate({ path: "groupIds", select: "name", strictPopulate: false });
    const groups = serializeContactGroups(
      (populated as unknown as { groupIds?: unknown[] }).groupIds,
      populated!.groupId,
    );

    res.json({
      contact: {
        id: populated!._id,
        name: populated!.name,
        phone: populated!.phone,
        email: populated!.email ?? null,
        attributes: (populated as unknown as { attributes?: Record<string, unknown> }).attributes ?? {},
        status: populated!.status,
        tags: (populated!.tags ?? [])
          .map(serializeContactTag)
          .filter((tag): tag is ContactTagView => tag !== null),
        group: serializeContactGroup(populated!.groupId) ?? groups[0] ?? null,
        groups,
      },
    });
  } catch {
    res.status(500).json({ error: "Internal server error" });
  }
});

// DELETE /api/contacts/:id  (single)
router.delete("/contacts/:id", async (req: AuthRequest, res) => {
  try {
    const result = await ContactModel.deleteOne({ _id: req.params["id"], userId: req.user!.userId });
    if (result.deletedCount === 0) { res.status(404).json({ error: "Contact not found" }); return; }
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Internal server error" });
  }
});

// POST /api/contacts/bulk-delete
router.post("/contacts/bulk-delete", async (req: AuthRequest, res) => {
  try {
    const { ids } = req.body as { ids?: string[] };
    if (!ids?.length) { res.status(400).json({ error: "ids array required" }); return; }
    const result = await ContactModel.deleteMany({ _id: { $in: ids }, userId: req.user!.userId });
    res.json({ deleted: result.deletedCount });
  } catch {
    res.status(500).json({ error: "Internal server error" });
  }
});

// POST /api/contacts/bulk-group  — assign group to multiple contacts
router.post("/contacts/bulk-group", async (req: AuthRequest, res) => {
  try {
    const { ids, groupId } = req.body as { ids?: string[]; groupId?: string };
    if (!ids?.length) { res.status(400).json({ error: "ids array required" }); return; }
    await ContactModel.updateMany(
      { _id: { $in: ids }, userId: req.user!.userId },
      { $set: { groupId: groupId || null } },
    );
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Internal server error" });
  }
});

// POST /api/contacts/bulk-tag  — add tags to multiple contacts
router.post("/contacts/bulk-tag", async (req: AuthRequest, res) => {
  try {
    const { ids, tagIds } = req.body as { ids?: string[]; tagIds?: string[] };
    if (!ids?.length || !tagIds?.length) { res.status(400).json({ error: "ids and tagIds required" }); return; }
    await ContactModel.updateMany(
      { _id: { $in: ids }, userId: req.user!.userId },
      { $addToSet: { tags: { $each: tagIds } } },
    );
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Internal server error" });
  }
});

// POST /api/contacts/import  — CSV import (name, phone, email columns)
router.post("/contacts/import", async (req: AuthRequest, res) => {
  try {
    const { csv } = req.body as { csv?: string };
    if (!csv) { res.status(400).json({ error: "csv field required" }); return; }

    const lines = csv.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length < 2) { res.status(400).json({ error: "CSV must have a header and at least one row" }); return; }

    const headers = lines[0]!.toLowerCase().split(",").map(h => h.trim().replace(/"/g, ""));
    const nameIdx = headers.indexOf("name");
    const phoneIdx = headers.indexOf("phone");
    const emailIdx = headers.indexOf("email");

    if (phoneIdx === -1) {
      res.status(400).json({ error: "CSV must have a 'phone' column" });
      return;
    }

    const docs = lines.slice(1).map(line => {
      const cols = line.split(",").map(c => c.trim().replace(/"/g, ""));
      const normalizedPhone = tryNormalizeContactPhone(cols[phoneIdx] ?? "");
      if (!normalizedPhone) return null;
      return {
        userId: req.user!.userId,
        name: nameIdx !== -1 ? cols[nameIdx] || "NA" : "NA",
        phone: normalizedPhone,
        email: emailIdx !== -1 ? cols[emailIdx] : undefined,
      };
    }).filter((d): d is NonNullable<typeof d> => Boolean(d));

    const existingPhones = await ContactModel.find({ userId: req.user!.userId })
      .select("phone")
      .lean();
    const newDocs = docs.filter((doc) =>
      !existingPhones.some((existing) => sameContactPhone(existing.phone, doc.phone)),
    );

    const result = await ContactModel.insertMany(newDocs, { ordered: false }).catch((err) => err);
    const inserted = result.insertedCount ?? result.length ?? newDocs.length;
    const createdContacts = Array.isArray(result)
      ? result
      : ((result as { insertedDocs?: Array<{ _id: mongoose.Types.ObjectId }> }).insertedDocs ?? []);
    await enrollNewContactsInTriggerCampaigns(
      req.user!.userId,
      createdContacts.map((contact) => contact._id),
    );
    void emitContactCreatedEvents(
      req.user!.userId,
      createdContacts.map((contact) => contact._id),
    );

    res.json({ imported: inserted, total: docs.length });
  } catch {
    res.status(500).json({ error: "Internal server error" });
  }
});

// GET /api/contacts/export  — returns CSV
router.get("/contacts/export", async (req: AuthRequest, res) => {
  try {
    const contacts = await ContactModel.find({ userId: req.user!.userId })
      .populate("tags", "name")
      .populate("groupId", "name")
      .sort({ createdAt: -1 });

    const displayName = (name: string | null | undefined, phone: string) => {
      const trimmedName = name?.trim() ?? "";
      const nameDigits = trimmedName.replace(/\D/g, "");
      const phoneDigits = phone.replace(/\D/g, "");
      return !trimmedName || trimmedName === phone.trim() || nameDigits === phoneDigits
        ? "NA"
        : trimmedName;
    };
    const rows = [
      ["Name", "Phone", "Email", "Tags", "Group", "Status"],
      ...contacts.map(c => [
        displayName(c.name, c.phone),
        c.phone,
        c.email ?? "",
        (c.tags as unknown as { name: string }[]).map(t => t.name).join(";"),
        (c.groupId as unknown as { name: string } | null)?.name ?? "",
        c.status,
      ]),
    ];

    const csvCell = (value: unknown) =>
      `"${String(value ?? "").replace(/"/g, '""')}"`;
    const csv = rows.map(row => row.map(csvCell).join(",")).join("\r\n");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", "attachment; filename=contacts.csv");
    // Excel and WPS need the UTF-8 BOM to recognize emoji and non-Latin names.
    res.send(`\uFEFF${csv}`);
  } catch {
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
