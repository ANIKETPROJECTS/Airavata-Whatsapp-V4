/**
 * Module 7: Live Chat — Conversations & Messages
 * Returns real conversation data from MongoDB and lets agents reply.
 */

import { Router, type Response } from "express";
import mongoose from "mongoose";
import multer from "multer";
import { MessageModel } from "../models/Message";
import { ContactModel } from "../models/Contact";
import { UserModel } from "../models/User";
import { GroupModel } from "../models/Group";
import { TagModel } from "../models/Tag";
import { sendTextMessage, uploadMedia, sendMediaMessage, mediaTypeFromMime } from "../lib/whatsapp";
import { authenticate, type AuthRequest } from "../middlewares/authenticate";
import { logger } from "../lib/logger";
import { withCreditCharge } from "../lib/creditDeduction";
import { deriveConversationTabState } from "../lib/conversationTabState";
import { buildConversationActivityMatch } from "../lib/conversationActivityQuery";
import { runWithTenant } from "../lib/tenantDatabase";
import { fastConversations } from "../lib/fastConversations";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 16 * 1024 * 1024 }, // 16 MB — Meta's limit
});

const router = Router();

// Update the customer profile from Live Chat. This route is separately
// permission-checked as Live Chat edit; contact-list edits use /contacts/:id.
router.put("/conversations/:contactId/profile", authenticate, async (req: AuthRequest, res) => {
  try {
    const userId = new mongoose.Types.ObjectId(req.user!.userId);
    const contactId = new mongoose.Types.ObjectId(req.params.contactId);
    const { name, email, attributes, tags, groupIds } = req.body as {
      name?: string;
      email?: string;
      attributes?: Record<string, unknown>;
      tags?: string[];
      groupIds?: string[];
    };
    const contact = await ContactModel.findOne({ _id: contactId, userId });
    if (!contact) return res.status(404).json({ error: "Contact not found" });

    if (name !== undefined) contact.name = name.trim() || "NA";
    if (email !== undefined) contact.email = email.trim();
    if (attributes !== undefined) {
      contact.set("attributes", attributes);
      contact.markModified("attributes");
    }
    if (tags !== undefined) {
      const tagIds = [...new Set(tags)];
      const validTags = await TagModel.find({ _id: { $in: tagIds }, userId }).select("_id").lean();
      if (validTags.length !== tagIds.length) {
        return res.status(400).json({ error: "Invalid tag selection" });
      }
      contact.tags = tagIds as unknown as typeof contact.tags;
    }
    if (groupIds !== undefined) {
      const validGroups = await GroupModel.find({ _id: { $in: groupIds }, userId }).select("_id").lean();
      if (validGroups.length !== groupIds.length) {
        return res.status(400).json({ error: "Invalid group selection" });
      }
      (contact as unknown as { groupIds: unknown[] }).groupIds = groupIds as unknown[];
      contact.groupId = (groupIds[0] || undefined) as unknown as typeof contact.groupId;
    }

    await contact.save();
    return res.json({ ok: true });
  } catch (err: unknown) {
    logger.error({ err }, "PUT /conversations/:contactId/profile failed");
    return res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

// ── GET /api/conversations
// Returns all conversations for the logged-in user (latest message per contact)

export async function legacyConversations(req: AuthRequest, res: Response, maximumLimit = 100, session?: mongoose.mongo.ClientSession, frozenNow?: number) {
  try {
    const userId = new mongoose.Types.ObjectId(req.user!.userId);
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), maximumLimit);
    const beforeAtRaw = typeof req.query.beforeAt === "string" ? req.query.beforeAt : "";
    const beforeId = typeof req.query.beforeId === "string" ? req.query.beforeId : "";
    const requestedTab = typeof req.query.tab === "string" ? req.query.tab.toUpperCase() : "";
    const requestedContactId = typeof req.query.contactId === "string" ? req.query.contactId : "";
    const requestedContactObjectId = requestedContactId
      ? mongoose.isValidObjectId(requestedContactId)
        ? new mongoose.Types.ObjectId(requestedContactId)
        : null
      : undefined;
    const search = typeof req.query.search === "string" ? req.query.search.trim().toLowerCase() : "";
    const fromRaw = typeof req.query.from === "string" ? req.query.from : "";
    const toRaw = typeof req.query.to === "string" ? req.query.to : "";

    // Aggregate: group messages by contactId, pick the latest message per contact.
    // Unread messages are calculated separately from Contact.lastReadAt so
    // opening a conversation can mark it read without mutating every Message.
    const convs = await MessageModel.aggregate([
      {
        $match: {
          userId,
          ...(requestedContactId ? { contactId: requestedContactObjectId } : {}),
        },
      },
      { $sort: { createdAt: -1 } },
      {
        $group: {
          _id: "$contactId",
          lastMessage: { $first: "$body" },
          lastMessageAt: { $first: "$createdAt" },
          lastDirection: { $first: "$direction" },
        },
      },
      { $sort: { lastMessageAt: -1, _id: -1 } },
      {
        $lookup: {
          from: "contacts",
          localField: "_id",
          foreignField: "_id",
          as: "contact",
        },
      },
      { $unwind: "$contact" },
    ]).session(session ?? null);

    const now = frozenNow ?? Date.now();
    const twentyFourHours = 24 * 60 * 60 * 1000;

    // Derive the Live Chat tabs from inbound replies and successful template sends.
    const activityRows = await MessageModel.aggregate([
      {
        $match: {
          ...buildConversationActivityMatch(userId),
          ...(requestedContactId ? { contactId: requestedContactObjectId } : {}),
        },
      },
      {
        $group: {
          _id: "$contactId",
          lastInboundAt: {
            $max: {
              $cond: [{ $eq: ["$direction", "INBOUND"] }, "$createdAt", null],
            },
          },
          lastTemplateSentAt: {
            $max: {
              $cond: [
                { $eq: ["$direction", "OUTBOUND"] },
                { $ifNull: ["$sentAt", "$createdAt"] },
                null,
              ],
            },
          },
        },
      },
    ]).session(session ?? null);
    const activityByContact = new Map(
      activityRows.map((row) => [
        String(row._id),
        {
          lastInboundAt: row.lastInboundAt as Date | null,
          lastTemplateSentAt: row.lastTemplateSentAt as Date | null,
        },
      ]),
    );

    const shaped = convs.map((c) => {
      const activity = activityByContact.get(String(c._id));
      const lastInbound = activity?.lastInboundAt ?? null;
      const lastTemplateSent = activity?.lastTemplateSentAt ?? null;
      const windowOpen = lastInbound
        ? now - new Date(lastInbound).getTime() < twentyFourHours
        : false;
      const tabState = deriveConversationTabState(
        lastInbound ? new Date(lastInbound).getTime() : null,
        lastTemplateSent ? new Date(lastTemplateSent).getTime() : null,
        now,
        c.contact.chatState === "CLOSED",
      );

      return {
        id: String(c._id),
        contactId: String(c._id),
        contactName:
          c.contact.name && c.contact.name !== c.contact.phone
            ? c.contact.name
            : "Unnamed contact",
        contactPhone: c.contact.phone ?? "",
        lastMessage: c.lastMessage ?? "",
        lastMessageAt: c.lastMessageAt,
        unread: 0,
        status:
          tabState === "CLOSED"
            ? "Closed"
            : tabState === "SENT"
              ? "Sent"
              : tabState === "OPEN"
                ? "Open"
                : c.contact.chatState === "CLOSED"
                  ? "Closed"
                  : "Open",
        windowOpen,
        tabState,
      };
    });

    const fromDate = fromRaw && !Number.isNaN(Date.parse(fromRaw)) ? new Date(fromRaw) : null;
    const toDate = toRaw && !Number.isNaN(Date.parse(toRaw)) ? new Date(toRaw) : null;
    const dateFiltered = shaped.filter((conversation) => {
      const activityDate = new Date(conversation.lastMessageAt);
      return (!fromDate || activityDate >= fromDate) && (!toDate || activityDate <= toDate);
    });
    const tabCounts = {
      Sent: dateFiltered.filter((conversation) => conversation.tabState === "SENT").length,
      Open: dateFiltered.filter((conversation) => conversation.tabState === "OPEN").length,
      Closed: dateFiltered.filter((conversation) => conversation.tabState === "CLOSED").length,
    };
    const filtered = dateFiltered.filter((conversation) => {
      const matchesTab = !requestedTab || conversation.tabState === requestedTab;
      const matchesSearch = !search ||
        conversation.contactName.toLowerCase().includes(search) ||
        conversation.contactPhone.toLowerCase().includes(search);
      return matchesTab && matchesSearch;
    });
    const beforeTime = beforeAtRaw ? Date.parse(beforeAtRaw) : NaN;
    const cursorFiltered = Number.isNaN(beforeTime)
      ? filtered
      : filtered.filter((conversation) => {
          const time = new Date(conversation.lastMessageAt).getTime();
          return time < beforeTime || (time === beforeTime && conversation.id < beforeId);
        });
    const page = cursorFiltered.slice(0, limit);
    const pageIds = page.map((conversation) => new mongoose.Types.ObjectId(conversation.contactId));
    const unreadRows = pageIds.length
      ? await MessageModel.aggregate([
          { $match: { userId, contactId: { $in: pageIds }, direction: "INBOUND" } },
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
        ]).session(session ?? null)
      : [];
    const unreadByContact = new Map(
      unreadRows.map((row) => [String(row._id), Number(row.unread ?? 0)]),
    );
    const conversations = page.map((conversation) => ({
      ...conversation,
      unread: unreadByContact.get(conversation.contactId) ?? 0,
    }));
    const last = conversations[conversations.length - 1];
    const hasMore = cursorFiltered.length > conversations.length;

    res.json({
      conversations,
      total: filtered.length,
      tabCounts,
      nextCursor: hasMore && last
        ? { beforeAt: last.lastMessageAt, beforeId: last.id }
        : null,
    });
  } catch (err: unknown) {
    logger.error({ err }, "GET /conversations failed");
    res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
}

router.get("/conversations", authenticate, async (req: AuthRequest, res) => {
  try {
    const fast = await fastConversations(new mongoose.Types.ObjectId(req.user!.userId), req.query);
    if (fast) { res.json(fast); return; }
    await legacyConversations(req, res);
  } catch (err) {
    logger.error({ err }, "Fast conversations failed; serving legacy response");
    await legacyConversations(req, res);
  }
});

// Delete selected conversation histories and their tenant-owned contacts.
router.post("/conversations/bulk-delete", authenticate, async (req: AuthRequest, res) => {
  try {
    const rawIds = (req.body as { contactIds?: unknown }).contactIds;
    if (
      !Array.isArray(rawIds) ||
      rawIds.length === 0 ||
      rawIds.length > 100 ||
      rawIds.some((id) => typeof id !== "string" || !mongoose.isValidObjectId(id))
    ) {
      res.status(400).json({ error: "contactIds must contain between 1 and 100 valid IDs" });
      return;
    }

    const userId = new mongoose.Types.ObjectId(req.user!.userId);
    const requestedIds = [...new Set(rawIds as string[])].map((id) => new mongoose.Types.ObjectId(id));
    const ownedContacts = await ContactModel.find({ _id: { $in: requestedIds }, userId })
      .select("_id")
      .lean();
    const ownedIds = ownedContacts.map((contact) => contact._id);

    if (ownedIds.length > 0) {
      await MessageModel.deleteMany({ userId, contactId: { $in: ownedIds } });
      await ContactModel.deleteMany({ userId, _id: { $in: ownedIds } });
    }

    res.json({ ok: true, deleted: ownedIds.length });
  } catch (err: unknown) {
    logger.error({ err }, "POST /conversations/bulk-delete failed");
    res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

// ── POST /api/conversations/:contactId/read
// Mark all inbound messages currently in a conversation as read for this agent.
router.post("/conversations/:contactId/read", authenticate, async (req: AuthRequest, res) => {
  try {
    const userId = new mongoose.Types.ObjectId(req.user!.userId);
    const contactId = new mongoose.Types.ObjectId(req.params.contactId);
    const contact = await ContactModel.findOneAndUpdate(
      { _id: contactId, userId },
      { $set: { lastReadAt: new Date(), unreadCount: 0 }, $inc: { conversationRevision: 1 } },
      { returnDocument: "after" },
    ).lean();
    if (!contact) return res.status(404).json({ error: "Contact not found" });
    res.json({ ok: true, unread: 0 });
  } catch (err: unknown) {
    logger.error({ err }, "POST /conversations/:contactId/read failed");
    res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

// ── PUT /api/conversations/:contactId/status
// Open or resolve a conversation. A new inbound message reopens it automatically.
router.put("/conversations/:contactId/status", authenticate, async (req: AuthRequest, res) => {
  try {
    const userId = new mongoose.Types.ObjectId(req.user!.userId);
    const contactId = new mongoose.Types.ObjectId(req.params.contactId);
    const requestedStatus = String((req.body as { status?: string }).status ?? "");
    if (!["Open", "Resolved"].includes(requestedStatus)) {
      return res.status(400).json({ error: "status must be Open or Resolved" });
    }

    const contact = await ContactModel.findOneAndUpdate(
      { _id: contactId, userId },
      {
        $set: {
          chatState: requestedStatus === "Resolved" ? "CLOSED" : "ACTIVE",
          ...(requestedStatus === "Resolved" ? { lastReadAt: new Date(), unreadCount: 0 } : {}),
        },
        ...(requestedStatus === "Resolved"
          ? { $unset: { aiSmartBotSessionStartedAt: 1, aiSmartBotLastActivityAt: 1 } }
          : {}),
      },
      { returnDocument: "after" },
    ).lean();
    if (!contact) return res.status(404).json({ error: "Contact not found" });
    res.json({
      ok: true,
      status: contact.chatState === "CLOSED" ? "Resolved" : "Open",
    });
  } catch (err: unknown) {
    logger.error({ err }, "PUT /conversations/:contactId/status failed");
    res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

// ── GET /api/conversations/:contactId/messages
// Returns paginated message history for a specific contact

router.get("/conversations/:contactId/messages", authenticate, async (req: AuthRequest, res): Promise<void> => {
  try {
    const userId = new mongoose.Types.ObjectId(req.user!.userId);
    const rawContactId = Array.isArray(req.params.contactId)
      ? req.params.contactId[0]
      : req.params.contactId;
    if (!rawContactId || !mongoose.isValidObjectId(rawContactId)) {
      res.status(400).json({ error: "Invalid contact ID" });
      return;
    }
    const contactId = new mongoose.Types.ObjectId(rawContactId);
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
    const beforeAt = typeof req.query.beforeAt === "string" ? req.query.beforeAt : "";
    const beforeId = typeof req.query.beforeId === "string" ? req.query.beforeId : "";

    const filter: Record<string, unknown> = { userId, contactId };
    if (beforeAt && !Number.isNaN(Date.parse(beforeAt))) {
      const beforeDate = new Date(beforeAt);
      filter.$or = [
        { createdAt: { $lt: beforeDate } },
        ...(mongoose.isValidObjectId(beforeId)
          ? [{ createdAt: beforeDate, _id: { $lt: new mongoose.Types.ObjectId(beforeId) } }]
          : []),
      ];
    }

    const fetched = await MessageModel.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1)
      .lean();
    const hasMore = fetched.length > limit;
    const page = fetched.slice(0, limit);
    const ownerUserId = String(userId);
    const unresolvedSenderIds = [...new Set(page
      .filter((message) =>
        message.direction === "OUTBOUND" &&
        !message.sentByName?.trim() &&
        message.sentByUserId &&
        String(message.sentByUserId) !== ownerUserId,
      )
      .map((message) => String(message.sentByUserId)))];
    const staffProfiles = unresolvedSenderIds.length > 0
      ? await UserModel.find({
          _id: { $in: unresolvedSenderIds },
          parentUserId: userId,
          accountType: "sub_user",
        })
          .select("_id displayName email")
          .lean()
      : [];
    const senderNameById = new Map<string, string>(
      staffProfiles.map((profile) => [
        String(profile._id),
        profile.displayName?.trim() || profile.email,
      ]),
    );

    const shaped = page.reverse().map((m) => ({
      id: String(m._id),
      direction: m.direction,
      body: m.body ?? "",
      mediaType: m.mediaType ?? null,
      mediaId: m.mediaId ?? null,
      mediaUrl: m.mediaUrl ?? null,
      mediaFilename: m.mediaFilename ?? null,
      flowData: (m as Record<string, unknown>).flowData ?? null,
      flowId: (m as Record<string, unknown>).flowId ? String((m as Record<string, unknown>).flowId) : null,
      sentByUserId: m.sentByUserId ? String(m.sentByUserId) : null,
      sentByName: m.sentByName?.trim() ||
        (m.direction === "OUTBOUND"
          ? (m.sentByUserId && String(m.sentByUserId) === ownerUserId
              ? "Admin"
              : m.sentByUserId
                ? senderNameById.get(String(m.sentByUserId)) ?? null
                : null)
          : null),
      status: m.status,
      whatsappMessageId: m.whatsappMessageId,
      failureReason: m.failureReason ?? null,
      metaErrorCode: m.metaErrorCode ?? null,
      metaErrorTitle: m.metaErrorTitle ?? null,
      metaErrorDetails: m.metaErrorDetails ?? null,
      sentAt: m.sentAt,
      deliveredAt: m.deliveredAt,
      readAt: m.readAt,
      createdAt: m.createdAt,
    }));

    const oldest = shaped[0];
    res.json({
      messages: shaped,
      nextCursor: hasMore && oldest
        ? { beforeAt: oldest.createdAt, beforeId: oldest.id }
        : null,
    });
  } catch (err: unknown) {
    logger.error({ err }, "GET /conversations/:contactId/messages failed");
    res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

// ── POST /api/conversations/:contactId/messages
// Send a free-text reply (only valid within 24-hour customer service window)

router.post("/conversations/:contactId/messages", authenticate, async (req: AuthRequest, res) => {
  try {
    const userId = new mongoose.Types.ObjectId(req.user!.userId);
    const contactId = new mongoose.Types.ObjectId(req.params.contactId);
    const { body } = req.body as { body: string };

    if (!body?.trim()) {
      return res.status(400).json({ error: "body is required" });
    }

    const contact = await ContactModel.findOne({ _id: contactId, userId }).lean();
    if (!contact) return res.status(404).json({ error: "Contact not found" });
    if (contact.status !== "active") {
      return res.status(400).json({
        error: `This contact is ${contact.status}. Change the contact status to Active before sending a message.`,
      });
    }

    // Verify 24-hour window
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const lastInbound = await MessageModel.findOne({
      userId,
      contactId,
      direction: "INBOUND",
      createdAt: { $gte: twentyFourHoursAgo },
    });
    if (!lastInbound) {
      return res.status(400).json({
        error: "24-hour customer service window is closed. Use a template message instead.",
      });
    }

    // Send via WhatsApp API
    const result = await withCreditCharge({
      userId,
      description: `Live Chat message to ${contact.phone}`,
      send: () => sendTextMessage(contact.phone, body.trim(), userId.toString()),
    });
    const waMessageId = result.messages?.[0]?.id ?? null;

    const msg = await MessageModel.create({
      userId,
      contactId,
      direction: "OUTBOUND",
      body: body.trim(),
      whatsappMessageId: waMessageId,
      status: "SENT",
      sentAt: new Date(),
      sentByUserId: new mongoose.Types.ObjectId(req.actor?.id ?? req.user!.userId),
      sentByName: req.actor?.isSubUser ? req.actor.name : "Admin",
    });

    res.status(201).json({
      message: {
        id: String(msg._id),
        direction: "OUTBOUND",
        body: msg.body,
        status: msg.status,
        whatsappMessageId: msg.whatsappMessageId,
        sentByName: msg.sentByName,
        createdAt: msg.createdAt,
      },
    });
  } catch (err: unknown) {
    logger.error({ err }, "POST /conversations/:contactId/messages failed");
    res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

// ── POST /api/conversations/:contactId/media
// Upload and send a media message (image, document, video, audio)

router.post(
  "/conversations/:contactId/media",
  authenticate,
  upload.single("file"),
  async (req: AuthRequest, res) => {
    const tenantUserId = req.user!.userId;
    try {
      // Multer's multipart event callbacks can outlive the AsyncLocalStorage
      // context established by authenticate, so re-enter it after the upload.
      await runWithTenant(tenantUserId, async () => {
        const userId = new mongoose.Types.ObjectId(tenantUserId);
        const contactId = new mongoose.Types.ObjectId(req.params.contactId);

        if (!req.file) {
          return res.status(400).json({ error: "No file uploaded" });
        }
        if (req.file.mimetype.toLowerCase().startsWith("image/") && req.file.size > 5 * 1024 * 1024) {
          return res.status(413).json({
            error: "WhatsApp images must be 5 MB or smaller. Choose a smaller image before sending.",
          });
        }

        const contact = await ContactModel.findOne({ _id: contactId, userId }).lean();
        if (!contact) return res.status(404).json({ error: "Contact not found" });

        // Verify 24-hour window
        const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const lastInbound = await MessageModel.findOne({
          userId,
          contactId,
          direction: "INBOUND",
          createdAt: { $gte: twentyFourHoursAgo },
        });
        if (!lastInbound) {
          return res.status(400).json({
            error: "24-hour customer service window is closed. Use a template message instead.",
          });
        }

        const { buffer, mimetype, originalname } = req.file;
        const type = mediaTypeFromMime(mimetype);

        // Reserve credits before the upload/send sequence; refund if either Meta call fails.
        const { mediaId, result } = await withCreditCharge({
          userId,
          description: `Live Chat media message to ${contact.phone}`,
          send: async () => {
            const mediaId = await uploadMedia(buffer, mimetype, originalname, tenantUserId);
           const result = await sendMediaMessage(
             contact.phone,
             mediaId,
             type,
             originalname,
              tenantUserId,
           );
           return { mediaId, result };
         },
       });
        const waMessageId = result.messages?.[0]?.id ?? null;

        // Persist the sent media reference in this tenant's MongoDB message history.
        const caption = (req.body as { caption?: string }).caption?.trim() ?? "";
        const msg = await MessageModel.create({
          userId,
          contactId,
          direction: "OUTBOUND",
          body: caption || originalname,
          mediaType: type,
          mediaId,
          mediaFilename: originalname,
          whatsappMessageId: waMessageId,
          status: "SENT",
          sentAt: new Date(),
          sentByUserId: new mongoose.Types.ObjectId(req.actor?.id ?? tenantUserId),
          sentByName: req.actor?.isSubUser ? req.actor.name : "Admin",
        });

        res.status(201).json({
          message: {
            id: String(msg._id),
            direction: "OUTBOUND",
            body: msg.body,
            mediaType: type,
            mediaFilename: originalname,
            status: msg.status,
            whatsappMessageId: msg.whatsappMessageId,
            sentByName: msg.sentByName,
            createdAt: msg.createdAt,
          },
        });
      });
    } catch (err: unknown) {
      logger.error({ err }, "POST /conversations/:contactId/media failed");
      res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
    }
  },
);

export default router;
