/**
 * Module 8: Campaigns — Create, launch, and report.
 * Sending deducts 1 credit per recipient and stores per-message records.
 */

import { Router, type Response } from "express";
import { once } from "node:events";
import { cachedValue, peekCachedValue } from "../lib/performanceCache";
import multer from "multer";
import mongoose from "mongoose";
import { CampaignModel } from "../models/Campaign";
import { ContactModel } from "../models/Contact";
import { TemplateModel } from "../models/Template";
import { FlowModel } from "../models/Flow";
import { MessageModel } from "../models/Message";
import { CampaignRecipientModel } from "../models/CampaignRecipient";
import { CampaignSendModel } from "../models/CampaignSend";
import { CampaignEnrollmentJobModel } from "../models/CampaignEnrollmentJob";
import { CampaignCsvImportModel } from "../models/CampaignCsvImport";
import { authenticate, type AuthRequest } from "../middlewares/authenticate";
import { logger } from "../lib/logger";
import { resolveAudience } from "../lib/audienceResolver";
import {
  getMetaMessagingAnalytics,
  uploadMedia,
  uploadTemplateSampleForMessage,
} from "../lib/whatsapp";
import {
  enrollContactsInTriggerCampaign,
  enrollNewContactsInTriggerCampaigns,
} from "../lib/triggerEnrollment";
import { emitContactCreatedEvents } from "../lib/clientWebhooks";
import {
  normalizeCampaignPhone as normalizeCampaignPhoneValue,
  normalizeContactPhone,
} from "../lib/contactPhone";
import {
  getTemplateMediaExample,
  getTemplateStructure,
  validateTemplateParameters,
} from "../lib/templateComponents";

const router = Router();
const CAMPAIGN_ENROLLMENT_BATCH_THRESHOLD = 250;
const TRIGGER_EVENTS = new Set(["inbound_message", "contact_created", "tag_added"]);
const campaignMediaUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024 },
});
const CAMPAIGN_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const CAMPAIGN_VIDEO_TYPES = new Set(["video/mp4", "video/3gpp"]);
const CAMPAIGN_DOCUMENT_TYPES = new Set([
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "text/plain",
]);

router.post(
  "/campaigns/header-media",
  authenticate,
  campaignMediaUpload.single("file"),
  async (req: AuthRequest, res) => {
    const file = req.file;
    const headerType = String(req.body?.headerType ?? "").toUpperCase();
    if (!file || !["IMAGE", "VIDEO", "DOCUMENT"].includes(headerType)) {
      return res.status(400).json({ error: "Choose an image, video, or document header file" });
    }

    const maxBytes = headerType === "IMAGE"
      ? 5 * 1024 * 1024
      : headerType === "VIDEO"
        ? 16 * 1024 * 1024
        : 100 * 1024 * 1024;
    const validMime = headerType === "IMAGE"
      ? CAMPAIGN_IMAGE_TYPES.has(file.mimetype)
      : headerType === "VIDEO"
        ? CAMPAIGN_VIDEO_TYPES.has(file.mimetype)
        : CAMPAIGN_DOCUMENT_TYPES.has(file.mimetype);
    if (!validMime) {
      return res.status(400).json({
        error: headerType === "IMAGE"
          ? "Choose a JPEG, PNG, or WebP image"
          : headerType === "VIDEO"
            ? "Choose an MP4 or 3GPP video"
            : "Choose a supported PDF, Word, Excel, PowerPoint, or TXT document",
      });
    }
    if (file.size > maxBytes) {
      return res.status(400).json({
        error: `${headerType === "IMAGE" ? "Image" : headerType === "VIDEO" ? "Video" : "Document"} exceeds its maximum allowed size`,
      });
    }

    try {
      const mediaId = await uploadMedia(
        file.buffer,
        file.mimetype,
        file.originalname,
        req.user!.userId,
      );
      return res.json({
        mediaId,
        fileName: file.originalname,
        mimeType: file.mimetype,
        size: file.size,
      });
    } catch (error: unknown) {
      return res.status(500).json({
        error: error instanceof Error ? error.message : "Campaign media upload failed",
      });
    }
  },
);

// ── Helpers ───────────────────────────────────────────────────────────────────

function shapeCampaign(
  c: Record<string, unknown> & { _id: unknown; templateId?: unknown },
  statsOverride?: unknown,
) {
  return {
    id: String(c._id),
    name: c.name,
    type: c.type ?? "QUICK",
    templateId: c.templateId ? String(c.templateId) : null,
    templateName:
      (c as Record<string, unknown> & { template?: Array<{ name: string }> })
        .template?.[0]?.name ?? null,
    audience: c.audience,
    variableValues: c.variableValues,
    scheduledAt: c.scheduledAt,
    status: c.status,
    stats: statsOverride ?? c.stats,
    creditCost: c.creditCost,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function getMetaErrorDetails(
  response: unknown,
  failureReason?: string | null,
  metaErrorCode?: number | null,
  metaErrorTitle?: string | null,
  metaErrorDetails?: string | null,
) {
  const error = asRecord(asRecord(response).error);
  const code = typeof error.code === "number" || typeof error.code === "string"
    ? String(error.code)
    : typeof metaErrorCode === "number"
      ? String(metaErrorCode)
    : failureReason?.match(/\bcode=([0-9]+)\b/)?.[1] ?? null;
  const reason =
    (typeof error.message === "string" ? error.message : null) ??
    metaErrorTitle ??
    failureReason ??
    null;
  return { code, reason, details: metaErrorDetails ?? null };
}

function buildTemplateRequestFallback(
  template: Record<string, unknown>,
  phoneNumber: string,
  variableValues: unknown,
) {
  const values = asRecord(variableValues);
  const indices = Object.keys(values)
    .map(Number)
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  const components = indices.length
    ? [{
        type: "body",
        parameters: indices.map((index) => ({
          type: "text",
          text: String(values[String(index)] ?? "")
            .replace(/\{\{name\}\}/gi, "")
            .replace(/\{\{phone\}\}/gi, phoneNumber),
        })),
      }]
    : undefined;

  return {
    method: "POST",
    path: null,
    body: {
      messaging_product: "whatsapp",
      to: phoneNumber.replace(/\D/g, ""),
      type: "template",
      template: {
        name: template.name ?? null,
        language: { code: template.language ?? "en_US" },
        ...(components?.length ? { components } : {}),
      },
    },
    reconstructed: true,
  };
}

interface ReconciledCampaignCounts {
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  totalRecords?: number;
  reserved?: number;
  sending?: number;
  skipped?: number;
  statusCounts?: Record<string, number>;
}

const CAMPAIGN_DETAIL_PAGE_SIZE = 50;
const CAMPAIGN_DETAIL_STATUS_TTL = 30_000;
const CAMPAIGN_EXPORT_BATCH_SIZE = 500;
const CAMPAIGN_SEND_STATUSES = new Set([
  "RESERVED",
  "SENDING",
  "SENT",
  "DELIVERED",
  "READ",
  "FAILED",
  "SKIPPED",
] as const);
const CAMPAIGN_RECIPIENT_STATUSES = new Set([
  "QUEUED",
  "ACTIVE",
  "WAITING",
  "COMPLETED",
  "FAILED",
  "SKIPPED",
  "OPTED_OUT",
] as const);

function pageFromQuery(value: unknown): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(parsed, 1_000_000) : 1;
}

function statusFilterFromQuery<T extends string>(value: unknown, allowed: ReadonlySet<T>): T | undefined {
  const status = String(value ?? "").trim().toUpperCase();
  return status && status !== "ALL" && allowed.has(status as T) ? status as T : undefined;
}

function csvLine(values: unknown[]): string {
  return `${values.map((value) => `"${String(value ?? "").replace(/"/g, '""')}"`).join(",")}\r\n`;
}

function exportFilename(name: unknown, suffix: string): string {
  const stem = String(name ?? "campaign")
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/gi, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase()
    .slice(0, 80) || "campaign";
  return `${stem}-${suffix}.csv`;
}

async function writeCsvChunk(res: Response, chunk: string) {
  if (!res.write(chunk)) await once(res, "drain");
}

async function getCachedCampaignStatusTotals(
  userId: mongoose.Types.ObjectId,
  campaignId: mongoose.Types.ObjectId,
): Promise<ReconciledCampaignCounts> {
  return cachedValue(
    `campaign-status-totals:${userId}:${campaignId}`,
    CAMPAIGN_DETAIL_STATUS_TTL,
    async () => {
      const [totals] = await CampaignSendModel.aggregate<ReconciledCampaignCounts & {
        sentOnly: number;
        deliveredOnly: number;
      }>([
        { $match: { userId, campaignId } },
        {
          $group: {
            _id: null,
            totalRecords: { $sum: 1 },
            sent: {
              $sum: {
                $cond: [{ $in: ["$status", ["SENT", "DELIVERED", "READ"]] }, 1, 0],
              },
            },
            delivered: {
              $sum: { $cond: [{ $in: ["$status", ["DELIVERED", "READ"]] }, 1, 0] },
            },
            read: { $sum: { $cond: [{ $eq: ["$status", "READ"] }, 1, 0] } },
            failed: { $sum: { $cond: [{ $eq: ["$status", "FAILED"] }, 1, 0] } },
            reserved: { $sum: { $cond: [{ $eq: ["$status", "RESERVED"] }, 1, 0] } },
            sending: { $sum: { $cond: [{ $eq: ["$status", "SENDING"] }, 1, 0] } },
            skipped: { $sum: { $cond: [{ $eq: ["$status", "SKIPPED"] }, 1, 0] } },
            sentOnly: { $sum: { $cond: [{ $eq: ["$status", "SENT"] }, 1, 0] } },
            deliveredOnly: { $sum: { $cond: [{ $eq: ["$status", "DELIVERED"] }, 1, 0] } },
          },
        },
        { $project: { _id: 0, totalRecords: 1, sent: 1, delivered: 1, read: 1, failed: 1, reserved: 1, sending: 1, skipped: 1, sentOnly: 1, deliveredOnly: 1 } },
      ]);
      const row = totals ?? {
        totalRecords: 0,
        sent: 0,
        delivered: 0,
        read: 0,
        failed: 0,
        reserved: 0,
        sending: 0,
        skipped: 0,
        sentOnly: 0,
        deliveredOnly: 0,
      };
      return {
        totalRecords: row.totalRecords ?? 0,
        sent: row.sent ?? 0,
        delivered: row.delivered ?? 0,
        read: row.read ?? 0,
        failed: row.failed ?? 0,
        reserved: row.reserved ?? 0,
        sending: row.sending ?? 0,
        skipped: row.skipped ?? 0,
        statusCounts: {
          RESERVED: row.reserved ?? 0,
          SENDING: row.sending ?? 0,
          SENT: row.sentOnly ?? 0,
          DELIVERED: row.deliveredOnly ?? 0,
          READ: row.read ?? 0,
          FAILED: row.failed ?? 0,
          SKIPPED: row.skipped ?? 0,
        },
      };
    },
  );
}

/**
 * Rebuild report counters from the latest state of each campaign send.
 *
 * Campaign.stats is maintained incrementally for fast writes, but webhook
 * delivery notifications can be retried by Meta. The message state is the
 * idempotent source of truth, so reports use per-send status rows to repair
 * both old inflated counters and any future duplicate notifications.
 */
export async function getReconciledCampaignCounts(
  userId: mongoose.Types.ObjectId,
  campaignIds: mongoose.Types.ObjectId[],
): Promise<Map<string, ReconciledCampaignCounts>> {
  if (campaignIds.length === 0) return new Map();

  const rows = await CampaignSendModel.aggregate<{
    _id: mongoose.Types.ObjectId;
    sent: number;
    delivered: number;
    read: number;
    failed: number;
  }>([
    {
      $match: {
        userId,
        campaignId: { $in: campaignIds },
      },
    },
    {
      $group: {
        _id: "$campaignId",
        sent: {
          $sum: {
            $cond: [
              { $in: ["$status", ["SENT", "DELIVERED", "READ"]] },
              1,
              0,
            ],
          },
        },
        delivered: {
          $sum: { $cond: [{ $in: ["$status", ["DELIVERED", "READ"]] }, 1, 0] },
        },
        read: { $sum: { $cond: [{ $eq: ["$status", "READ"] }, 1, 0] } },
        failed: { $sum: { $cond: [{ $eq: ["$status", "FAILED"] }, 1, 0] } },
      },
    },
  ]);

  return new Map(
    rows.map((row) => [
      String(row._id),
      {
        sent: row.sent ?? 0,
        delivered: row.delivered ?? 0,
        read: row.read ?? 0,
        failed: row.failed ?? 0,
      },
    ]),
  );
}

export function statsForCampaign(
  campaign: Record<string, unknown> & { _id: unknown },
  reconciledCounts: Map<string, ReconciledCampaignCounts>,
): unknown {
  const counts = reconciledCounts.get(String(campaign._id));
  const storedStats =
    campaign.stats && typeof campaign.stats === "object"
      ? (campaign.stats as Record<string, unknown>)
      : {};
  return {
    ...storedStats,
    ...(counts ?? {
      sent: storedStats.sent ?? 0,
      delivered: storedStats.delivered ?? 0,
      read: storedStats.read ?? 0,
      failed: storedStats.failed ?? 0,
    }),
  };
}

type CsvCampaignContactInput = {
  phone?: unknown;
  name?: unknown;
  email?: unknown;
  attributes?: unknown;
};

type ResolvedCsvContact = {
  _id: mongoose.Types.ObjectId;
  name: string;
  phone: string;
  status: "active" | "blocked" | "unsubscribed";
};

function normalizeCampaignPhone(value: unknown): string | null {
  try {
    return normalizeCampaignPhoneValue(value);
  } catch {
    return null;
  }
}

function canonicalPhone(phone: string): string {
  return phone.replace(/\D/g, "");
}

/**
 * Resolve CSV numbers inside the tenant transaction. Existing contacts are
 * reused regardless of status so blocked/unsubscribed contacts cannot be
 * bypassed by creating a second contact with the same number.
 */
async function resolveCsvContacts(
  userId: mongoose.Types.ObjectId,
  rows: CsvCampaignContactInput[],
  session: mongoose.ClientSession,
): Promise<{
  contacts: ResolvedCsvContact[];
  created: ResolvedCsvContact[];
  invalid: string[];
}> {
  const uniqueRows = new Map<string, {
    phone: string;
    name?: string;
    email?: string;
    attributes?: Record<string, string>;
  }>();
  const invalid: string[] = [];

  for (const row of rows) {
    const rawPhone = String(row.phone ?? "").trim();
    const phone = normalizeCampaignPhone(rawPhone);
    if (!phone) {
      if (rawPhone) invalid.push(rawPhone);
      continue;
    }

    const key = canonicalPhone(phone);
    if (uniqueRows.has(key)) continue;

    const attributes =
      row.attributes && typeof row.attributes === "object"
        ? Object.fromEntries(
            Object.entries(row.attributes as Record<string, unknown>)
              .map(([key, value]) => [key, String(value ?? "").trim()])
              .filter(([, value]) => value),
          )
        : undefined;
    const name = String(row.name ?? "").trim();
    const email = String(row.email ?? "").trim();
    uniqueRows.set(key, {
      phone,
      ...(name ? { name } : {}),
      ...(email ? { email } : {}),
      ...(attributes && Object.keys(attributes).length ? { attributes } : {}),
    });
  }

  const entries = [...uniqueRows.values()];
  if (!entries.length) return { contacts: [], created: [], invalid };

  const phoneVariants = [
    ...new Set(
      entries.flatMap(({ phone }) => {
        const digits = canonicalPhone(phone);
        return [phone, digits];
      }),
    ),
  ];

  // Contact.phone is stored in canonical +<country-code><number> form.
  // Match only this campaign's audience using the { userId, phone } index,
  // with digit-only variants for older imported records, rather than loading
  // every contact in the tenant into memory.
  const existing = await ContactModel.find({
    userId,
    phone: { $in: phoneVariants },
  })
    .select("_id name phone status")
    .session(session)
    .lean();
  const existingByPhone = new Map<string, ResolvedCsvContact>();
  for (const contact of existing) {
    const key = normalizeContactPhone(contact.phone);
    const canonicalKey = canonicalPhone(key);
    if (!existingByPhone.has(canonicalKey)) {
      existingByPhone.set(canonicalKey, {
        _id: contact._id as mongoose.Types.ObjectId,
        name: contact.name,
        phone: normalizeContactPhone(contact.phone),
        status: contact.status,
      });
    }
  }

  const newEntries = entries.filter(
    entry => !existingByPhone.has(canonicalPhone(entry.phone)),
  );
  let created: ResolvedCsvContact[] = [];
  if (newEntries.length) {
    const inserted = await ContactModel.insertMany(
      newEntries.map(entry => ({
        userId,
        name: entry.name || entry.phone,
        phone: entry.phone,
        ...(entry.email ? { email: entry.email } : {}),
        ...(entry.attributes ? { attributes: entry.attributes } : {}),
        status: "active",
      })),
      { ordered: true, session },
    );
    created = inserted.map(contact => ({
      _id: contact._id as mongoose.Types.ObjectId,
      name: contact.name,
      phone: contact.phone,
      status: contact.status,
    }));
    await enrollNewContactsInTriggerCampaigns(
      userId,
      created.map((contact) => contact._id),
      { session },
    );
  }

  return {
    contacts: [
      ...entries
        .map(entry => existingByPhone.get(canonicalPhone(entry.phone)))
        .filter((contact): contact is ResolvedCsvContact => Boolean(contact)),
      ...created,
    ],
    created,
    invalid,
  };
}

/** Resolve all unique contacts for a campaign's audience (contactIds + groups) */
async function resolveRecipients(
  userId: mongoose.Types.ObjectId,
  contactIds: string[],
  groupIds: string[],
  session: mongoose.ClientSession,
): Promise<
  Array<{ _id: mongoose.Types.ObjectId; name: string; phone: string }>
> {
  const byId = contactIds.length
    ? await ContactModel.find({
        userId,
        _id: { $in: contactIds.map((id) => new mongoose.Types.ObjectId(id)) },
        status: "active",
      })
        .select("_id name phone")
        .session(session)
        .lean()
    : [];

  const byGroup = groupIds.length
    ? await ContactModel.find({
        userId,
        $or: [
          { groupId: { $in: groupIds.map((id) => new mongoose.Types.ObjectId(id)) } },
          { groupIds: { $in: groupIds.map((id) => new mongoose.Types.ObjectId(id)) } },
        ],
        status: "active",
      })
        .select("_id name phone")
        .session(session)
        .lean()
    : [];

  // Deduplicate by _id
  const seen = new Set<string>();
  const all: Array<{
    _id: mongoose.Types.ObjectId;
    name: string;
    phone: string;
  }> = [];
  for (const c of [...byId, ...byGroup]) {
    const key = String(c._id);
    if (!seen.has(key)) {
      seen.add(key);
      all.push({
        _id: c._id as mongoose.Types.ObjectId,
        name: c.name,
        phone: c.phone,
      });
    }
  }
  return all;
}

/** Substitute {{N}} placeholders in the template body for display in live chat */
function resolveBody(
  body: string,
  variableValues: Record<string, string>,
  contact: { name: string; phone: string },
): string {
  return body.replace(/\{\{(\d+)\}\}/g, (_, index: string) => {
    let value = variableValues[index] ?? "";
    value = value.replace(/\{\{name\}\}/gi, contact.name);
    value = value.replace(/\{\{phone\}\}/gi, contact.phone);
    return value || `{{${index}}}`;
  });
}

// ── GET /api/campaigns ────────────────────────────────────────────────────────

router.get("/campaigns", authenticate, async (req: AuthRequest, res) => {
  try {
    const userId = new mongoose.Types.ObjectId(req.user!.userId);

    const campaigns = await CampaignModel.aggregate([
      { $match: { userId } },
      { $sort: { createdAt: -1 } },
      {
        $lookup: {
          from: "templates",
          localField: "templateId",
          foreignField: "_id",
          as: "template",
        },
      },
    ]);

    const storedCampaignCounts = new Map<string, ReconciledCampaignCounts>();
    res.json({
      campaigns: campaigns.map((campaign) =>
        shapeCampaign(campaign, statsForCampaign(campaign, storedCampaignCounts)),
      ),
    });
  } catch (err: unknown) {
    res
      .status(500)
      .json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

// ── GET /api/campaigns/deep-analytics ─────────────────────────────────────────
// Attribute each inbound reply to the most recent campaign send in its 24-hour
// window. A reply is assigned to at most one campaign and contacts are counted
// once per campaign.
router.get("/campaigns/deep-analytics", authenticate, async (req: AuthRequest, res) => {
  try {
    const rawRange = String(req.query.range ?? "30");
    if (rawRange !== "7" && rawRange !== "30") {
      return res.status(400).json({ error: "range must be 7 or 30 days" });
    }

    const userId = new mongoose.Types.ObjectId(req.user!.userId);
    const rangeDays = rawRange === "7" ? 7 : 30;
    const end = new Date();
    const start = new Date(end.getTime() - rangeDays * 24 * 60 * 60 * 1000);
    const sends = await CampaignSendModel.find({
      userId,
      sentAt: { $gte: start, $lte: end },
      status: { $in: ["SENT", "DELIVERED", "READ"] },
    })
      .select("campaignId contactId templateId status sentAt")
      .sort({ sentAt: 1, _id: 1 })
      .lean();

    const campaignIds = [...new Set(sends.map((send) => String(send.campaignId)))]
      .map((id) => new mongoose.Types.ObjectId(id));
    const contactIds = [...new Set(sends.map((send) => String(send.contactId)))]
      .map((id) => new mongoose.Types.ObjectId(id));
    const templateIds = [...new Set(
      sends.map((send) => send.templateId ? String(send.templateId) : "").filter(Boolean),
    )]
      .map((id) => new mongoose.Types.ObjectId(id));

    const [campaigns, contacts, templates, inboundMessages] = await Promise.all([
      campaignIds.length
        ? CampaignModel.find({ userId, _id: { $in: campaignIds } }).select("_id name status createdAt").lean()
        : Promise.resolve([]),
      contactIds.length
        ? ContactModel.find({ userId, _id: { $in: contactIds } }).select("_id name phone status").lean()
        : Promise.resolve([]),
      templateIds.length
        ? TemplateModel.find({ userId, _id: { $in: templateIds } }).select("_id name category").lean()
        : Promise.resolve([]),
      contactIds.length
        ? MessageModel.find({
            userId,
            contactId: { $in: contactIds },
            direction: "INBOUND",
            createdAt: { $gte: start, $lte: end },
          }).select("contactId createdAt").sort({ createdAt: 1, _id: 1 }).lean()
        : Promise.resolve([]),
    ]);

    const sendsByContact = new Map<string, typeof sends>();
    for (const send of sends) {
      const key = String(send.contactId);
      const rows = sendsByContact.get(key) ?? [];
      rows.push(send);
      sendsByContact.set(key, rows);
    }

    const contactsById = new Map(contacts.map((contact) => [String(contact._id), contact]));
    const repliesByCampaign = new Map<string, Map<string, Date>>();
    const replyWindowMs = 24 * 60 * 60 * 1000;
    for (const message of inboundMessages) {
      const contactKey = String(message.contactId);
      const sentRows = sendsByContact.get(contactKey) ?? [];
      const messageTime = message.createdAt.getTime();
      let matchedSend: (typeof sends)[number] | undefined;
      for (const send of sentRows) {
        const sentAt = send.sentAt?.getTime();
        if (sentAt !== undefined && sentAt <= messageTime && messageTime - sentAt <= replyWindowMs) {
          matchedSend = send;
        }
        if (sentAt !== undefined && sentAt > messageTime) break;
      }
      if (!matchedSend) continue;

      const campaignKey = String(matchedSend.campaignId);
      const responders = repliesByCampaign.get(campaignKey) ?? new Map<string, Date>();
      if (!responders.has(contactKey)) responders.set(contactKey, message.createdAt);
      repliesByCampaign.set(campaignKey, responders);
    }

    const sendTotals = new Map<string, { recipients: Set<string>; sent: number; delivered: number; read: number }>();
    for (const send of sends) {
      const campaignKey = String(send.campaignId);
      const totals = sendTotals.get(campaignKey) ?? {
        recipients: new Set<string>(),
        sent: 0,
        delivered: 0,
        read: 0,
      };
      totals.recipients.add(String(send.contactId));
      totals.sent += 1;
      if (send.status === "DELIVERED" || send.status === "READ") totals.delivered += 1;
      if (send.status === "READ") totals.read += 1;
      sendTotals.set(campaignKey, totals);
    }

    return res.json({
      rangeDays,
      start: start.toISOString(),
      end: end.toISOString(),
      invoice: {
        status: "UNAVAILABLE",
        message: "Meta invoice balances are not available from WhatsApp pricing analytics.",
        billingHubUrl: "https://business.facebook.com/billing_hub/accounts/",
      },
      campaigns: campaigns.map((campaign) => {
        const campaignKey = String(campaign._id);
        const totals = sendTotals.get(campaignKey);
        const responders = repliesByCampaign.get(campaignKey) ?? new Map<string, Date>();
        const sent = totals?.sent ?? 0;
        const recipientCount = totals?.recipients.size ?? 0;
        return {
          id: campaignKey,
          name: campaign.name,
          status: campaign.status,
          sent,
          delivered: totals?.delivered ?? 0,
          read: totals?.read ?? 0,
          recipients: recipientCount,
          replies: responders.size,
          replyRate: recipientCount > 0 ? Number(((responders.size / recipientCount) * 100).toFixed(1)) : null,
          spendEstimate: null,
          spendEstimateUnavailableReason: "Meta does not attribute WABA charges to individual campaigns.",
          responders: [...responders.entries()].flatMap(([contactId, repliedAt]) => {
            const contact = contactsById.get(contactId);
            return contact ? [{
              contactId,
              name: contact.name,
              phone: contact.phone,
              repliedAt: repliedAt.toISOString(),
              retargetable: contact.status === "active",
            }] : [];
          }).sort((a, b) => a.repliedAt.localeCompare(b.repliedAt)),
        };
      }).sort((a, b) => b.sent - a.sent),
    });
  } catch (err: unknown) {
    logger.error({ err, userId: req.user?.userId }, "GET /campaigns/deep-analytics failed");
    return res.status(500).json({
      error: err instanceof Error ? err.message : "Unable to load campaign analytics",
    });
  }
});

router.get("/campaigns/:id/responders", authenticate, async (req: AuthRequest, res) => {
  try {
    const userId = new mongoose.Types.ObjectId(req.user!.userId);
    if (!mongoose.isValidObjectId(String(req.params.id))) {
      return res.status(400).json({ error: "Invalid campaign ID" });
    }
    const campaignId = new mongoose.Types.ObjectId(String(req.params.id));
    const campaign = await CampaignModel.findOne({ _id: campaignId, userId })
      .select("_id")
      .lean();
    if (!campaign) return res.status(404).json({ error: "Campaign not found" });

    const sends = await CampaignSendModel.find({
      userId,
      campaignId,
      status: { $in: ["SENT", "DELIVERED", "READ"] },
      sentAt: { $exists: true },
    })
      .select("contactId sentAt")
      .sort({ sentAt: 1, _id: 1 })
      .lean();
    const contactIds = [...new Set(sends.map((send) => String(send.contactId)))];
    if (!contactIds.length) return res.json({ responders: [], total: 0 });

    const sendTimesByContact = new Map<string, number[]>();
    for (const send of sends) {
      const key = String(send.contactId);
      const times = sendTimesByContact.get(key) ?? [];
      if (send.sentAt) times.push(send.sentAt.getTime());
      sendTimesByContact.set(key, times);
    }
    const firstSentAt = sends[0]!.sentAt!;
    const lastSentAt = sends[sends.length - 1]!.sentAt!;
    const inbound = await MessageModel.find({
      userId,
      contactId: { $in: contactIds.map((id) => new mongoose.Types.ObjectId(id)) },
      direction: "INBOUND",
      createdAt: { $gte: firstSentAt, $lte: new Date(lastSentAt.getTime() + 24 * 60 * 60 * 1000) },
    }).select("contactId createdAt").sort({ createdAt: 1, _id: 1 }).lean();
    const repliedAtByContact = new Map<string, Date>();
    for (const message of inbound) {
      const key = String(message.contactId);
      const times = sendTimesByContact.get(key) ?? [];
      const messageTime = message.createdAt.getTime();
      if (times.some((sentAt) => sentAt <= messageTime && messageTime - sentAt <= 24 * 60 * 60 * 1000) && !repliedAtByContact.has(key)) {
        repliedAtByContact.set(key, message.createdAt);
      }
    }
    const contacts = await ContactModel.find({
      userId,
      _id: { $in: [...repliedAtByContact.keys()].map((id) => new mongoose.Types.ObjectId(id)) },
    }).select("_id name phone status").lean();
    const responders = contacts.map((contact) => ({
      contactId: String(contact._id),
      name: contact.name,
      phone: contact.phone,
      status: contact.status,
      repliedAt: repliedAtByContact.get(String(contact._id))?.toISOString() ?? null,
    }));
    return res.json({ responders, total: responders.length });
  } catch (err: unknown) {
    logger.error({ err, userId: req.user?.userId }, "GET /campaigns/:id/responders failed");
    return res.status(500).json({ error: err instanceof Error ? err.message : "Unable to load campaign responders" });
  }
});

// ── GET /api/campaigns/:id ────────────────────────────────────────────────────

router.get("/campaigns/:id", authenticate, async (req: AuthRequest, res) => {
  try {
    const userId = new mongoose.Types.ObjectId(req.user!.userId);
    const campaignId = new mongoose.Types.ObjectId(String(req.params.id));
    const page = pageFromQuery(req.query.page);
    const status = statusFilterFromQuery(req.query.status, CAMPAIGN_SEND_STATUSES);
    const pageFilter = { userId, campaignId, ...(status ? { status } : {}) };

    const [campaign] = await CampaignModel.aggregate([
      {
        $match: {
          _id: campaignId,
          userId,
        },
      },
      {
        $lookup: {
          from: "templates",
          localField: "templateId",
          foreignField: "_id",
          as: "template",
        },
      },
    ]);

    if (!campaign) return res.status(404).json({ error: "Campaign not found" });

    const statusTotals = await getCachedCampaignStatusTotals(userId, campaignId);
    const recipientProgress = await cachedValue(
      `campaign-recipient-progress:${userId}:${campaignId}`,
      CAMPAIGN_DETAIL_STATUS_TTL,
      async () => {
        const [progress] = await CampaignRecipientModel.aggregate<{
          queued: number;
          active: number;
          waiting: number;
          completed: number;
          failed: number;
          skipped: number;
          optedOut: number;
          safetyPausedCount: number;
          resumesAt: Date | null;
        }>([
          { $match: { campaignId, userId } },
          {
            $group: {
              _id: null,
              queued: { $sum: { $cond: [{ $eq: ["$status", "QUEUED"] }, 1, 0] } },
              active: { $sum: { $cond: [{ $eq: ["$status", "ACTIVE"] }, 1, 0] } },
              waiting: { $sum: { $cond: [{ $eq: ["$status", "WAITING"] }, 1, 0] } },
              completed: { $sum: { $cond: [{ $eq: ["$status", "COMPLETED"] }, 1, 0] } },
              failed: { $sum: { $cond: [{ $eq: ["$status", "FAILED"] }, 1, 0] } },
              skipped: { $sum: { $cond: [{ $eq: ["$status", "SKIPPED"] }, 1, 0] } },
              optedOut: { $sum: { $cond: [{ $eq: ["$status", "OPTED_OUT"] }, 1, 0] } },
              safetyPausedCount: {
                $sum: {
                  $cond: [
                    {
                      $and: [
                        { $eq: ["$status", "QUEUED"] },
                        {
                          $regexMatch: {
                            input: { $ifNull: ["$lastError", ""] },
                            regex: "Daily WhatsApp messaging limit safeguard reached",
                          },
                        },
                      ],
                    },
                    1,
                    0,
                  ],
                },
              },
              resumesAt: {
                $max: {
                  $cond: [
                    {
                      $and: [
                        { $eq: ["$status", "QUEUED"] },
                        {
                          $regexMatch: {
                            input: { $ifNull: ["$lastError", ""] },
                            regex: "Daily WhatsApp messaging limit safeguard reached",
                          },
                        },
                      ],
                    },
                    "$nextActionAt",
                    null,
                  ],
                },
              },
            },
          },
        ]);
        return progress ?? null;
      },
    );

    const sends = await CampaignSendModel.find(pageFilter)
      .select("contactId status whatsappMessageId updatedAt metaErrorCode failureReason metaErrorTitle metaErrorDetails")
      .sort({ createdAt: 1, _id: 1 })
      .skip((page - 1) * CAMPAIGN_DETAIL_PAGE_SIZE)
      .limit(CAMPAIGN_DETAIL_PAGE_SIZE)
      .lean();
    const total = status
      ? statusTotals.statusCounts?.[status] ?? 0
      : statusTotals.totalRecords ?? 0;
    const contactIds = [...new Set(sends.map((send) => String(send.contactId)))];
    const contacts = contactIds.length
      ? await ContactModel.find({
          userId,
          _id: { $in: contactIds.map((id) => new mongoose.Types.ObjectId(id)) },
        })
          .select("_id phone")
          .lean()
      : [];
    const phoneByContact = new Map(contacts.map((contact) => [String(contact._id), contact.phone]));

    const campaignRecord = campaign as Record<string, unknown> & {
      _id: unknown;
      template?: Array<Record<string, unknown>>;
    };
    const template = asRecord(campaignRecord.template?.[0]);
    const messageDetails = sends.map((send) => {
      const error = getMetaErrorDetails(
        null,
        send.failureReason,
        send.metaErrorCode,
        send.metaErrorTitle,
        send.metaErrorDetails,
      );
      const phoneNumber = phoneByContact.get(String(send.contactId)) ?? "—";
      return {
        id: String(send._id),
        phoneNumber,
        contactName: null,
        status: send.status,
        messageId: send.whatsappMessageId ?? null,
        updatedAt: send.updatedAt,
        errorCode: error.code,
        errorReason: error.reason,
        errorDetails: error.details,
        request: null,
        response: null,
      };
    });

    const reconciledCounts = new Map([[String(campaignRecord._id), statusTotals]]);

    return res.json({
      campaign: shapeCampaign(campaignRecord, statsForCampaign(campaignRecord, reconciledCounts)),
      statusTotals,
      recipientProgress: {
        queued: recipientProgress?.queued ?? 0,
        active: recipientProgress?.active ?? 0,
        waiting: recipientProgress?.waiting ?? 0,
        completed: recipientProgress?.completed ?? 0,
        failed: recipientProgress?.failed ?? 0,
        skipped: recipientProgress?.skipped ?? 0,
        optedOut: recipientProgress?.optedOut ?? 0,
        safetyPausedCount: recipientProgress?.safetyPausedCount ?? 0,
        resumesAt: recipientProgress?.resumesAt?.toISOString() ?? null,
      },
      messages: [],
      messageDetails,
      messageDetailsPagination: {
        page,
        pageSize: CAMPAIGN_DETAIL_PAGE_SIZE,
        total,
        totalPages: Math.max(1, Math.ceil(total / CAMPAIGN_DETAIL_PAGE_SIZE)),
        status: status ?? "ALL",
      },
      apiRequest: {
        templateName: template.name ?? null,
        language: template.language ?? null,
        variables: campaign.variableValues ?? {},
        phoneNumbers: messageDetails.map((detail) => detail.phoneNumber),
        payloads: [],
      },
      rawResponses: [],
    });
  } catch (err: unknown) {
    return res
      .status(500)
      .json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

router.get("/campaigns/:id/payloads", authenticate, async (req: AuthRequest, res) => {
  try {
    const userId = new mongoose.Types.ObjectId(req.user!.userId);
    const campaignId = new mongoose.Types.ObjectId(String(req.params.id));
    const page = pageFromQuery(req.query.page);
    const status = statusFilterFromQuery(req.query.status, CAMPAIGN_SEND_STATUSES);
    const pageFilter = { userId, campaignId, ...(status ? { status } : {}) };
    const campaign = await CampaignModel.exists({ _id: campaignId, userId });
    if (!campaign) return res.status(404).json({ error: "Campaign not found" });

    const sends = await CampaignSendModel.find(pageFilter)
      .select("contactId status whatsappMessageId requestPayload responsePayload failureReason")
      .sort({ createdAt: 1, _id: 1 })
      .skip((page - 1) * CAMPAIGN_DETAIL_PAGE_SIZE)
      .limit(CAMPAIGN_DETAIL_PAGE_SIZE)
      .lean();
    const contactIds = [...new Set(sends.map((send) => String(send.contactId)))];
    const contacts = contactIds.length
      ? await ContactModel.find({
          userId,
          _id: { $in: contactIds.map((id) => new mongoose.Types.ObjectId(id)) },
        })
          .select("_id phone")
          .lean()
      : [];
    const phoneByContact = new Map(contacts.map((contact) => [String(contact._id), contact.phone]));
    return res.json({
      payloads: sends.map((send) => ({
        phoneNumber: phoneByContact.get(String(send.contactId)) ?? "—",
        messageId: send.whatsappMessageId ?? null,
        status: send.status,
        request: send.requestPayload ??
          (send.whatsappMessageId ? { messages: [{ id: send.whatsappMessageId }], reconstructed: true } : null),
        response: send.responsePayload ??
          (send.failureReason ? { error: { message: send.failureReason }, reconstructed: true } : null),
      })),
    });
  } catch (err: unknown) {
    return res.status(500).json({ error: err instanceof Error ? err.message : "Unable to load campaign payloads" });
  }
});

router.get("/campaigns/:id/export", authenticate, async (req: AuthRequest, res) => {
  try {
    const userId = new mongoose.Types.ObjectId(req.user!.userId);
    const campaignId = new mongoose.Types.ObjectId(String(req.params.id));
    const status = statusFilterFromQuery(req.query.status, CAMPAIGN_SEND_STATUSES);
    const campaign = await CampaignModel.findOne({ _id: campaignId, userId })
      .select("name")
      .lean();
    if (!campaign) return res.status(404).json({ error: "Campaign not found" });

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${exportFilename(campaign.name, "messages")}"`);
    await writeCsvChunk(res, `\uFEFF${csvLine([
      "Phone Number",
      "Status",
      "Message ID",
      "Updated timestamp",
      "Error Code",
      "Error Reason",
      "Error Details",
    ])}`);

    let after: { createdAt: Date; _id: mongoose.Types.ObjectId } | undefined;
    while (!res.destroyed) {
      const cursorFilter = after
        ? {
            $or: [
              { createdAt: { $gt: after.createdAt } },
              { createdAt: after.createdAt, _id: { $gt: after._id } },
            ],
          }
        : {};
      const batch = await CampaignSendModel.find({
        userId,
        campaignId,
        ...(status ? { status } : {}),
        ...cursorFilter,
      })
        .select("_id contactId status whatsappMessageId updatedAt createdAt responsePayload failureReason metaErrorCode metaErrorTitle metaErrorDetails")
        .sort({ createdAt: 1, _id: 1 })
        .limit(CAMPAIGN_EXPORT_BATCH_SIZE)
        .lean();
      if (!batch.length) break;

      const contactIds = [...new Set(batch.map((send) => String(send.contactId)))];
      const contacts = contactIds.length
        ? await ContactModel.find({
            userId,
            _id: { $in: contactIds.map((id) => new mongoose.Types.ObjectId(id)) },
          })
            .select("_id phone")
            .lean()
        : [];
      const phoneByContact = new Map(contacts.map((contact) => [String(contact._id), contact.phone]));
      for (const send of batch) {
        const error = getMetaErrorDetails(
          send.responsePayload,
          send.failureReason,
          send.metaErrorCode,
          send.metaErrorTitle,
          send.metaErrorDetails,
        );
        await writeCsvChunk(res, csvLine([
          phoneByContact.get(String(send.contactId)) ?? "—",
          send.status,
          send.whatsappMessageId ?? "",
          send.updatedAt instanceof Date ? send.updatedAt.toISOString() : "",
          error.code ?? "",
          error.reason ?? "",
          error.details ?? "",
        ]));
      }
      const last = batch[batch.length - 1]!;
      after = { createdAt: last.createdAt, _id: last._id as mongoose.Types.ObjectId };
      if (batch.length < CAMPAIGN_EXPORT_BATCH_SIZE) break;
    }
    return res.end();
  } catch (err: unknown) {
    if (res.headersSent) {
      res.destroy(err instanceof Error ? err : undefined);
      return;
    }
    return res.status(500).json({ error: err instanceof Error ? err.message : "Unable to export campaign messages" });
  }
});

router.get("/campaigns/:id/remaining-numbers/export", authenticate, async (req: AuthRequest, res) => {
  try {
    const userId = new mongoose.Types.ObjectId(req.user!.userId);
    const campaignId = new mongoose.Types.ObjectId(String(req.params.id));
    const campaign = await CampaignModel.findOne({ _id: campaignId, userId })
      .select("name")
      .lean();
    if (!campaign) return res.status(404).json({ error: "Campaign not found" });

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${exportFilename(campaign.name, "remaining-numbers")}"`);
    await writeCsvChunk(res, `\uFEFF${csvLine(["Phone Number"])}`);

    let after: { createdAt: Date; _id: mongoose.Types.ObjectId } | undefined;
    while (!res.destroyed) {
      const cursorFilter = after
        ? {
            $or: [
              { createdAt: { $gt: after.createdAt } },
              { createdAt: after.createdAt, _id: { $gt: after._id } },
            ],
          }
        : {};
      const batch = await CampaignRecipientModel.find({
        userId,
        campaignId,
        status: { $in: ["QUEUED", "ACTIVE"] },
        ...cursorFilter,
      })
        .select("_id contactId createdAt")
        .sort({ createdAt: 1, _id: 1 })
        .limit(CAMPAIGN_EXPORT_BATCH_SIZE)
        .lean();
      if (!batch.length) break;

      const contactIds = [...new Set(batch.map((recipient) => String(recipient.contactId)))];
      const contacts = contactIds.length
        ? await ContactModel.find({
            userId,
            _id: { $in: contactIds.map((id) => new mongoose.Types.ObjectId(id)) },
          })
            .select("_id phone")
            .lean()
        : [];
      const phoneByContact = new Map(contacts.map((contact) => [String(contact._id), contact.phone]));
      for (const recipient of batch) {
        const phone = phoneByContact.get(String(recipient.contactId));
        if (phone) await writeCsvChunk(res, csvLine([phone]));
      }
      const last = batch[batch.length - 1]!;
      after = { createdAt: last.createdAt, _id: last._id as mongoose.Types.ObjectId };
      if (batch.length < CAMPAIGN_EXPORT_BATCH_SIZE) break;
    }
    return res.end();
  } catch (err: unknown) {
    if (res.headersSent) {
      res.destroy(err instanceof Error ? err : undefined);
      return;
    }
    return res.status(500).json({ error: err instanceof Error ? err.message : "Unable to export remaining recipients" });
  }
});

router.get("/campaigns/:id/recipients", authenticate, async (req: AuthRequest, res) => {
  try {
    const userId = new mongoose.Types.ObjectId(req.user!.userId);
    const campaignId = new mongoose.Types.ObjectId(String(req.params.id));
    const page = pageFromQuery(req.query.page);
    const status = statusFilterFromQuery(req.query.status, CAMPAIGN_RECIPIENT_STATUSES);
    const filter = { campaignId, userId, ...(status ? { status } : {}) };
    const campaign = await CampaignModel.exists({ _id: campaignId, userId });
    if (!campaign) return res.status(404).json({ error: "Campaign not found" });
    const [rows, total] = await Promise.all([
      CampaignRecipientModel.find(filter)
        .select("contactId status")
        .sort({ createdAt: 1, _id: 1 })
        .skip((page - 1) * CAMPAIGN_DETAIL_PAGE_SIZE)
        .limit(CAMPAIGN_DETAIL_PAGE_SIZE)
        .lean(),
      CampaignRecipientModel.countDocuments(filter),
    ]);
    const contactIds = [...new Set(rows.map((row) => String(row.contactId)))];
    const contacts = contactIds.length
      ? await ContactModel.find({
          userId,
          _id: { $in: contactIds.map((id) => new mongoose.Types.ObjectId(id)) },
        })
          .select("_id phone")
          .lean()
      : [];
    const phoneByContact = new Map(contacts.map((contact) => [String(contact._id), contact.phone]));
    return res.json({
      recipients: rows.map((row) => ({
        status: row.status,
        contactId: { phone: phoneByContact.get(String(row.contactId)) ?? null },
      })),
      pagination: {
        page,
        pageSize: CAMPAIGN_DETAIL_PAGE_SIZE,
        total,
        totalPages: Math.max(1, Math.ceil(total / CAMPAIGN_DETAIL_PAGE_SIZE)),
        status: status ?? "ALL",
      },
    });
  } catch (err: unknown) {
    return res.status(500).json({ error: err instanceof Error ? err.message : "Internal server error" });
  }
});

router.delete("/campaigns/:id", authenticate, async (req: AuthRequest, res) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      await session.abortTransaction();
      return res.status(400).json({ error: "Invalid campaign ID" });
    }

    const userId = new mongoose.Types.ObjectId(req.user!.userId);
    const campaignId = new mongoose.Types.ObjectId(req.params.id);
    const campaign = await CampaignModel.findOne({ _id: campaignId, userId })
      .session(session)
      .lean();

    if (!campaign) {
      await session.abortTransaction();
      return res.status(404).json({ error: "Campaign not found" });
    }

    if (campaign.status !== "FAILED") {
      await session.abortTransaction();
      return res.status(400).json({
        error: "Only failed campaigns can be deleted",
      });
    }

    const pendingRecipients = await CampaignRecipientModel.countDocuments({
      campaignId,
      userId,
      status: { $in: ["QUEUED", "ACTIVE", "WAITING"] },
    }).session(session);

    if (pendingRecipients > 0) {
      await session.abortTransaction();
      return res.status(409).json({
        error: "This campaign still has queued messages and cannot be deleted",
      });
    }

    await MessageModel.deleteMany({ campaignId, userId }).session(session);
    await CampaignSendModel.deleteMany({ campaignId, userId }).session(session);
    await CampaignRecipientModel.deleteMany({ campaignId, userId }).session(session);
    await CampaignModel.deleteOne({ _id: campaignId, userId }).session(session);

    await session.commitTransaction();
    return res.json({ deleted: true, campaignId: String(campaignId) });
  } catch (err: unknown) {
    await session.abortTransaction().catch(() => {});
    return res.status(500).json({
      error: err instanceof Error ? err.message : "Unable to delete campaign",
    });
  } finally {
    session.endSession();
  }
});

router.post("/campaigns/:id/enroll", authenticate, async (req: AuthRequest, res) => {
  try {
    const userId = new mongoose.Types.ObjectId(req.user!.userId);
    const campaign = await CampaignModel.findOne({ _id: req.params.id, userId }).lean();
    if (!campaign) return res.status(404).json({ error: "Campaign not found" });
    if (campaign.type !== "TRIGGER") return res.status(400).json({ error: "Only Trigger campaigns can be event-enrolled" });
    const { contactIds = [] } = req.body as { contactIds?: string[] };
    const result = await enrollContactsInTriggerCampaign(
      userId,
      campaign._id as mongoose.Types.ObjectId,
      Array.isArray(contactIds) ? contactIds : [],
    );
    return res.status(result.enrolled > 0 ? 201 : 200).json(result);
  } catch {
    res.status(500).json({ error: "Unable to enroll trigger contacts" });
  }
});

// ── GET /api/contacts/:contactId/campaigns ───────────────────────────────────
// Return campaigns that have actually run for this contact, with the latest
// per-recipient WhatsApp status (SENT, DELIVERED, READ, or FAILED).
router.get("/contacts/:contactId/campaigns", authenticate, async (req: AuthRequest, res) => {
  try {
    const userId = new mongoose.Types.ObjectId(req.user!.userId);
    const contactId = new mongoose.Types.ObjectId(req.params.contactId);

    const messages = await MessageModel.find({
      userId,
      contactId,
      campaignId: { $exists: true, $ne: null },
    })
      .sort({ createdAt: -1 })
      .select("campaignId status createdAt sentAt deliveredAt readAt")
      .lean();

    const latestByCampaign = new Map<string, (typeof messages)[number]>();
    for (const message of messages) {
      const campaignId = String(message.campaignId);
      if (!latestByCampaign.has(campaignId)) latestByCampaign.set(campaignId, message);
    }

    const campaignIds = [...latestByCampaign.keys()].map(id => new mongoose.Types.ObjectId(id));
    const campaigns = await CampaignModel.find({ _id: { $in: campaignIds }, userId })
      .populate("templateId", "name")
      .sort({ createdAt: -1 })
      .lean();

    res.json({
      campaigns: campaigns.map(campaign => {
        const message = latestByCampaign.get(String(campaign._id));
        const template = campaign.templateId as unknown as { name?: string } | null;
        return {
          id: String(campaign._id),
          name: campaign.name,
          templateName: template?.name ?? null,
          status: campaign.status,
          recipientStatus: message?.status ?? "QUEUED",
          sentAt: message?.sentAt ?? null,
          deliveredAt: message?.deliveredAt ?? null,
          readAt: message?.readAt ?? null,
          createdAt: campaign.createdAt,
        };
      }),
    });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
});

// ── POST /api/campaigns ───────────────────────────────────────────────────────
// Creates and immediately launches (or schedules) a campaign.

router.post("/campaigns", authenticate, async (req: AuthRequest, res) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const userId = new mongoose.Types.ObjectId(req.user!.userId);
    const {
      name,
      type = "QUICK",
      templateId,
      flowId,
      contactIds = [],
      groupIds = [],
      variableValues = {},
      headerValues: requestedHeaderValues = {},
      scheduledAt,
      phoneNumbers = [],
      csvContacts = [],
      tagId,
      tagIds = [],
      segmentId,
      filter,
      steps = [],
      trigger,
       clientRequestId,
    } = req.body as {
      name: string;
      type?: "QUICK" | "CSV" | "SEGMENT" | "FLOW" | "DRIP" | "TRIGGER";
      templateId?: string;
      flowId?: string;
      contactIds?: string[];
      groupIds?: string[];
      variableValues?: Record<string, string>;
      headerValues?: Record<string, string>;
      scheduledAt?: string;
      phoneNumbers?: string[];
      csvContacts?: CsvCampaignContactInput[];
      tagId?: string;
      tagIds?: string[];
      segmentId?: string;
      filter?: Record<string, unknown>;
      steps?: Array<Record<string, unknown>>;
      trigger?: Record<string, unknown>;
      clientRequestId?: string;
    };
    const headerValues: Record<string, string> = { ...requestedHeaderValues };
    const isCsvCampaign = type === "CSV";
    const isFlowCampaign = type === "FLOW";
    let normalizedTrigger: { event: string } | undefined;

    if (type === "TRIGGER") {
      const requestedEvent =
        typeof trigger?.event === "string" ? trigger.event : "";
      const canonicalEvent =
        requestedEvent === "new_contact_added" ? "contact_created" : requestedEvent;
      if (!TRIGGER_EVENTS.has(canonicalEvent)) {
        await session.abortTransaction();
        session.endSession();
        return res.status(400).json({
          error: "A valid trigger event is required",
          allowedEvents: [...TRIGGER_EVENTS],
        });
      }
      normalizedTrigger = { event: canonicalEvent };
    }

    if (!name || (!templateId && !(isFlowCampaign && flowId))) {
      return res
        .status(400)
        .json({
          error: isFlowCampaign
            ? "name and flowId are required"
            : "name and templateId are required",
        });
    }

    let template = null;
    let flow = null;
    if (isFlowCampaign) {
      if (!flowId || !mongoose.isValidObjectId(flowId)) {
        return res.status(400).json({ error: "A valid flowId is required" });
      }
      flow = await FlowModel.findOne({ _id: flowId, userId }).lean();
      if (!flow) return res.status(404).json({ error: "Flow not found" });
      if (flow.status !== "PUBLISHED" || !flow.metaFlowId) {
        return res.status(400).json({ error: "Flow must be published before sending" });
      }
    } else {
      // Validate template belongs to user and is APPROVED
      template = await TemplateModel.findOne({
        _id: templateId,
        userId,
      }).lean();
      if (!template) return res.status(404).json({ error: "Template not found" });
      if (String(template.status).toUpperCase() !== "APPROVED") {
        return res
          .status(400)
          .json({ error: "Only APPROVED templates can be used in campaigns" });
      }
      const templateStructure = getTemplateStructure(template);
      if (
        templateStructure.requiresMediaHeader &&
        !String(headerValues.media ?? "").trim()
      ) {
        const sampleUrl = getTemplateMediaExample(template);
        if (sampleUrl) {
          headerValues.media = await uploadTemplateSampleForMessage(
            sampleUrl,
            templateStructure.headerFormat as "IMAGE" | "VIDEO" | "DOCUMENT",
            String(userId),
          );
          if (templateStructure.headerFormat === "DOCUMENT") {
            headerValues.mediaFilename = `${template.name}.pdf`;
          }
          logger.info(
            {
              userId: String(userId),
              templateName: template.name,
              headerType: templateStructure.headerFormat,
            },
            "Using approved template media sample for campaign",
          );
        }
      }
      const missingParameters = validateTemplateParameters(
        template,
        variableValues,
        headerValues,
      );
      if (missingParameters.length > 0) {
        await session.abortTransaction();
        session.endSession();
        return res.status(400).json({
          error: `Missing required template parameters: ${missingParameters.join(", ")}`,
          missingParameters,
        });
      }
    }

    const csvRows = Array.isArray(csvContacts) && csvContacts.length
      ? csvContacts
      : (Array.isArray(phoneNumbers) ? phoneNumbers.map(phone => ({ phone })) : []);
    if (isCsvCampaign && csvRows.length > CAMPAIGN_ENROLLMENT_BATCH_THRESHOLD) {
      const requestId = typeof clientRequestId === "string" ? clientRequestId.trim() : "";
      if (!requestId) {
        await session.abortTransaction();
        session.endSession();
        res.status(400).json({ error: "A campaign request ID is required for large CSV uploads. Reload the page and retry." });
        return;
      }
      const existingImport = await CampaignCsvImportModel.findOne({ userId, requestId }).session(session).lean();
      if (existingImport) {
        const existingCampaign = await CampaignModel.findOne({ _id: existingImport.campaignId, userId }).session(session).lean();
        await session.abortTransaction();
        session.endSession();
        res.status(202).json({ campaign: existingCampaign ? {
          id: String(existingCampaign._id), name: existingCampaign.name, status: existingCampaign.status,
          stats: existingCampaign.stats, creditCost: existingCampaign.creditCost,
        } : null, import: { id: String(existingImport._id), status: existingImport.status } });
        return;
      }
      const campaign = await CampaignModel.create([{
        userId, name, type, templateId: new mongoose.Types.ObjectId(templateId),
        createdBy: new mongoose.Types.ObjectId(req.actor?.id ?? req.user!.userId),
        ...(req.actor?.isSubUser ? { createdByName: req.actor.name } : {}),
        audience: { contactIds: [], groupIds: [] }, variableValues, headerValues,
        scheduledAt: scheduledAt ? new Date(scheduledAt) : undefined,
        status: "PREPARING",
        stats: { totalRecipients: csvRows.length, sent: 0, delivered: 0, read: 0, failed: 0 },
        creditCost: csvRows.length,
      }], { session });
      const createdImport = await CampaignCsvImportModel.create([{
        userId, campaignId: campaign[0]!._id, requestId, rows: csvRows,
        processedCount: 0, contactIds: [], status: "QUEUED",
      }], { session });
      await session.commitTransaction();
      session.endSession();
      res.status(202).json({
        campaign: { id: String(campaign[0]!._id), name: campaign[0]!.name, status: "PREPARING",
          stats: campaign[0]!.stats, creditCost: campaign[0]!.creditCost },
        import: { id: String(createdImport[0]!._id), status: "QUEUED", totalRows: csvRows.length },
      });
      return;
    }

    // Resolve contacts by raw phone numbers (Quick / Tags / Flow campaigns)
    let phoneContactIds: string[] = [];
    let createdContactIdsForWebhook: mongoose.Types.ObjectId[] = [];
    if (isCsvCampaign) {
      const csvRows = Array.isArray(csvContacts) && csvContacts.length
        ? csvContacts
        : (Array.isArray(phoneNumbers) ? phoneNumbers.map(phone => ({ phone })) : []);
      const csvResolution = await resolveCsvContacts(userId, csvRows, session);
      if (csvResolution.invalid.length > 0) {
        await session.abortTransaction();
        session.endSession();
        return res.status(400).json({
          error: `CSV contains invalid phone numbers: ${csvResolution.invalid.slice(0, 5).join(", ")}`,
        });
      }
      createdContactIdsForWebhook = csvResolution.created.map((contact) => contact._id);
      phoneContactIds = csvResolution.contacts
        .filter(contact => contact.status === "active")
        .map(contact => String(contact._id));
    } else if (phoneNumbers.length > 0) {
      const normalizedPhoneNumbers = [
        ...new Set(
          phoneNumbers.flatMap((phone) => {
            try {
              return [normalizeContactPhone(phone)];
            } catch {
              return [];
            }
          }),
        ),
      ];
      const phoneLookupVariants = [
        ...new Set(
          normalizedPhoneNumbers.flatMap((phone) => [phone, phone.slice(1)]),
        ),
      ];
      const matchingContacts = await ContactModel.find({
        userId,
        status: "active",
        phone: { $in: phoneLookupVariants },
      })
        .select("_id")
        .lean();
      phoneContactIds = matchingContacts.map((contact) => String(contact._id));
    }

    // Resolve contacts by tag
    let tagContactIds: string[] = [];
    if (tagId) {
      const byTag = await ContactModel.find({
        userId,
        tags: new mongoose.Types.ObjectId(tagId),
        status: "active",
      })
        .select("_id")
        .lean();
      tagContactIds = byTag.map((c) => String(c._id));
    }

    const audienceContacts = segmentId || filter || tagIds.length
      ? await resolveAudience(userId, {
          contactIds: [...contactIds, ...phoneContactIds],
          groupIds,
          tagIds: tagIds.length ? tagIds : tagId ? [tagId] : [],
          segmentId,
          filter: filter as never,
        })
      : null;
    const allContactIds = [
      ...new Set([...contactIds, ...phoneContactIds, ...tagContactIds]),
    ];

    const recipients = audienceContacts ?? await resolveRecipients(userId, allContactIds, groupIds, session);
    if (recipients.length === 0) {
      await session.abortTransaction();
      session.endSession();
      return res
        .status(400)
        .json({ error: "No active contacts found for the selected audience" });
    }

    // Create campaign record
    const isScheduled = !!scheduledAt && new Date(scheduledAt) > new Date();
    const deferred = isScheduled || type === "DRIP" || type === "TRIGGER" || isFlowCampaign;
    const useBatchedEnrollment =
      recipients.length > CAMPAIGN_ENROLLMENT_BATCH_THRESHOLD;
    const campaign = await CampaignModel.create(
      [
        {
          userId,
          createdBy: new mongoose.Types.ObjectId(req.actor?.id ?? req.user!.userId),
          ...(req.actor?.isSubUser ? { createdByName: req.actor.name } : {}),
          name,
          type,
          ...(templateId ? { templateId: new mongoose.Types.ObjectId(templateId) } : {}),
          ...(flowId ? { flowId: new mongoose.Types.ObjectId(flowId) } : {}),
          audience: {
            contactIds: contactIds.map((id) => new mongoose.Types.ObjectId(id)),
            groupIds: groupIds.map((id) => new mongoose.Types.ObjectId(id)),
            ...(segmentId ? { segmentId: new mongoose.Types.ObjectId(segmentId) } : {}),
            ...(filter ? { filter } : {}),
          },
          variableValues,
          headerValues,
          scheduledAt: scheduledAt ? new Date(scheduledAt) : undefined,
          status: useBatchedEnrollment
            ? "PREPARING"
            : deferred
              ? "SCHEDULED"
              : "SENDING",
          ...(steps.length ? { steps } : {}),
          ...(normalizedTrigger ? { trigger: normalizedTrigger } : {}),
          stats: {
            totalRecipients: recipients.length,
            sent: 0,
            delivered: 0,
            read: 0,
            failed: 0,
          },
          creditCost: recipients.length,
        },
      ],
      { session },
    );

    const camp = campaign[0]!;
    if (useBatchedEnrollment) {
      await CampaignEnrollmentJobModel.create(
        [
          {
            userId,
            campaignId: camp._id,
            contactIds: recipients.map((contact) => contact._id),
            processedCount: 0,
            status: "QUEUED",
          },
        ],
        { session },
      );
    } else {
      await CampaignRecipientModel.insertMany(
        recipients.map((contact) => ({
          userId,
          campaignId: camp._id,
          contactId: contact._id,
          status: "QUEUED",
          currentStepId: "initial",
          ...(type === "TRIGGER"
            ? {}
            : { nextActionAt: scheduledAt ? new Date(scheduledAt) : new Date() }),
        })),
        { ordered: false, session },
      );
    }

    await session.commitTransaction();
    session.endSession();
    if (createdContactIdsForWebhook.length > 0) {
      void emitContactCreatedEvents(userId, createdContactIdsForWebhook);
    }

    // Respond immediately so the UI isn't blocked
    res.status(useBatchedEnrollment ? 202 : 201).json({
      campaign: {
        id: String(camp._id),
        name: camp.name,
        status: camp.status,
        stats: camp.stats,
        creditCost: camp.creditCost,
      },
    });

    // Every campaign now runs through the durable worker queue. Returning
    // after enrollment avoids leaving request-owned ACTIVE recipients behind
    // if the API process restarts while a large send is in progress.
    return;
  } catch (err: unknown) {
    await session.abortTransaction().catch(() => {});
    session.endSession();
    if (!res.headersSent) {
      res
        .status(500)
        .json({ error: err instanceof Error ? err.message : "Unknown error" });
    }
  }
});

// ── Dashboard stats ───────────────────────────────────────────────────────────

router.get(
  "/campaigns/stats/summary",
  authenticate,
  async (req: AuthRequest, res) => {
    try {
      const userId = new mongoose.Types.ObjectId(req.user!.userId);

      const campaigns = await CampaignModel.find({ userId })
        .select("_id stats")
        .lean();
      const storedCampaignCounts = new Map<string, ReconciledCampaignCounts>();
      const stats = campaigns.reduce(
        (totals, campaign) => {
          const campaignStats = statsForCampaign(campaign, storedCampaignCounts) as {
            sent?: number;
            delivered?: number;
            read?: number;
            failed?: number;
          };
          totals.totalSent += campaignStats.sent ?? 0;
          totals.totalDelivered += campaignStats.delivered ?? 0;
          totals.totalRead += campaignStats.read ?? 0;
          totals.totalFailed += campaignStats.failed ?? 0;
          return totals;
        },
        {
          totalSent: 0,
          totalDelivered: 0,
          totalRead: 0,
          totalFailed: 0,
          campaignCount: campaigns.length,
        },
      );

      res.json({
        stats,
      });
    } catch (err: unknown) {
      res
        .status(500)
        .json({ error: err instanceof Error ? err.message : "Unknown error" });
    }
  },
);

/**
 * Dashboard messaging totals.
 *
 * Unlike campaign reports, this includes every unique outbound WhatsApp
 * message in the tenant: test templates, Live Chat replies, Flow messages,
 * chatbot sends, and campaign messages. The latest persisted status for each
 * WhatsApp message is the source of truth, so Meta's duplicate status
 * webhooks cannot inflate the overview.
 */
export async function messageStatsSummary(req: AuthRequest, res: import("express").Response) {
    try {
      const userId = new mongoose.Types.ObjectId(req.user!.userId);
      type MetaStatsCacheEntry =
        | { state: "ready"; value: Awaited<ReturnType<typeof getMetaMessagingAnalytics>> }
        | { state: "not-connected" }
        | { state: "unavailable" };
      const hasMessageId = {
        $and: [
          { $ne: ["$whatsappMessageId", null] },
          { $ne: ["$whatsappMessageId", ""] },
        ],
      };

      const mongoStats = await cachedValue(`message-stats:${userId}`, 15_000, async () => {
      const [row] = await MessageModel.aggregate<{
        totalSent: number;
        totalDelivered: number;
        totalRead: number;
        totalFailed: number;
      }>([
        {
          $match: {
            userId,
            direction: "OUTBOUND",
          },
        },
        { $sort: { updatedAt: 1, _id: 1 } },
        {
          $group: {
            _id: {
              $cond: [hasMessageId, "$whatsappMessageId", { $toString: "$_id" }],
            },
            status: { $last: "$status" },
            hasWhatsappMessageId: { $max: { $cond: [hasMessageId, 1, 0] } },
          },
        },
        {
          $group: {
            _id: null,
            totalSent: {
              $sum: {
                $cond: [
                  {
                    $or: [
                      { $in: ["$status", ["SENT", "DELIVERED", "READ"]] },
                      { $eq: ["$hasWhatsappMessageId", 1] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            totalDelivered: {
              $sum: {
                $cond: [{ $in: ["$status", ["DELIVERED", "READ"]] }, 1, 0],
              },
            },
            totalRead: {
              $sum: {
                $cond: [{ $eq: ["$status", "READ"] }, 1, 0],
              },
            },
            totalFailed: {
              $sum: {
                $cond: [{ $eq: ["$status", "FAILED"] }, 1, 0],
              },
            },
          },
        },
      ]);
      const totalReceived = await MessageModel.countDocuments({
        userId,
        direction: "INBOUND",
      });

      return {
        totalSent: row?.totalSent ?? 0,
        totalDelivered: row?.totalDelivered ?? 0,
        totalRead: row?.totalRead ?? 0,
        totalFailed: row?.totalFailed ?? 0,
        totalReceived,
      };
      });

      let stats: {
        totalSent: number | null;
        totalDelivered: number | null;
        totalRead: number;
        totalFailed: number;
        totalReceived: number | null;
      } = mongoStats;
      type AnalyticsSource = "META" | "MONGODB" | "PENDING" | "UNAVAILABLE";
      let source: {
        sent: AnalyticsSource;
        delivered: AnalyticsSource;
        read: "MONGODB";
        failed: "MONGODB";
        received: AnalyticsSource;
      } = {
        sent: "MONGODB",
        delivered: "MONGODB",
        read: "MONGODB",
        failed: "MONGODB",
        received: "MONGODB",
      };
      let metaWindow: { start: number; end: number; lookbackDays: number } | null = null;

      try {
        // Refresh in the background, but never label local counts as Meta totals
        // while the first authoritative response is still loading.
        const metaKey = `meta-message-stats:${userId}`;
        void cachedValue<MetaStatsCacheEntry>(metaKey, 60_000, async () => {
          try {
            return {
              state: "ready",
              value: await getMetaMessagingAnalytics(String(userId)),
            };
          } catch (err) {
            logger.warn({ err, userId: String(userId) }, "Background Meta analytics refresh failed");
            const message = err instanceof Error ? err.message : "";
            if ([
              "WhatsApp is not connected for this account",
              "Stored WhatsApp credentials are missing a WABA ID",
            ].includes(message)) {
              return { state: "not-connected" };
            }
            return { state: "unavailable" };
          }
        });
        const metaResult = peekCachedValue<MetaStatsCacheEntry>(metaKey);
        if (metaResult?.state === "ready") {
          const metaStats = metaResult.value;
        stats = {
          ...mongoStats,
          totalSent: metaStats.sent,
          totalDelivered: metaStats.delivered,
          totalReceived: metaStats.received,
        };
        source = {
          ...source,
          sent: "META",
          delivered: "META",
          received: "META",
        };
        metaWindow = {
          start: metaStats.start,
          end: metaStats.end,
          lookbackDays: metaStats.lookbackDays,
        };
        } else if (metaResult?.state === "not-connected") {
          // No connected WABA exists, so the local message records remain the
          // appropriate source for this workspace.
        } else {
          const sourceState = metaResult?.state === "unavailable" ? "UNAVAILABLE" : "PENDING";
          stats = {
            ...mongoStats,
            totalSent: null,
            totalDelivered: null,
            totalReceived: null,
          };
          source = {
            ...source,
            sent: sourceState,
            delivered: sourceState,
            received: sourceState,
          };
        }
      } catch (err: unknown) {
        // Accounts that have not connected WhatsApp yet still get the local
        // overview. A connected account's Meta API errors are surfaced below
        // instead of silently presenting stale local totals.
        if (
          !(err instanceof Error) ||
          ![
            "WhatsApp is not connected for this account",
            "Stored WhatsApp credentials are missing a WABA ID",
          ].includes(err.message)
        ) {
          throw err;
        }
      }

      res.json({
        stats: {
          ...stats,
        },
        source,
        metaWindow,
      });
    } catch (err: unknown) {
      logger.error(
        { err, tenantUserId: req.user!.userId },
        "GET /messages/stats/summary failed",
      );
      res
        .status(500)
        .json({ error: err instanceof Error ? err.message : "Unknown error" });
    }
}
router.get("/messages/stats/summary", authenticate, messageStatsSummary);

export default router;
