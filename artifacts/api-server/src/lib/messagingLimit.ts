import mongoose from "mongoose";
import { MessageModel } from "../models/Message";
import { UserModel } from "../models/User";
import { getCredentials } from "./whatsapp";
import { logger } from "./logger";

const GRAPH_BASE = "https://graph.facebook.com/v22.0";
const REFRESH_INTERVAL_MS = 15 * 60 * 1000;
const SAFETY_RATIO = 0.95;

type StoredUserLimit = {
  whatsappMessagingLimitTier?: string | null;
  whatsappMessagingLimit?: number | null;
  whatsappMessagingLimitFetchedAt?: Date | null;
  timezone?: string | null;
};

export type MessagingLimitSnapshot = {
  tier?: string;
  limit?: number | null;
  fetchedAt?: Date;
};

export type MessagingLimitCheck =
  | { allowed: true; uniqueContactsMessagedToday: number; snapshot: MessagingLimitSnapshot }
  | {
      allowed: false;
      uniqueContactsMessagedToday: number;
      limit: number;
      threshold: number;
      resumeAt: Date;
      timezone: string;
      snapshot: MessagingLimitSnapshot;
    };

export type DailyMessagingUsage = {
  usedUniqueContactsToday: number;
  limitStatus: "LIMITED" | "UNLIMITED" | "UNKNOWN";
  metaLimit: number | null;
  safetyCap: number | null;
  remainingBeforePause: number | null;
  safetyPercent: number;
  resetAt: string;
  timezone: string;
};

function parseMessagingLimitTier(value: string | undefined): number | null | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toUpperCase();
  if (normalized.includes("UNLIMITED")) return null;

  const match = normalized.match(/(?:TIER[_-]?)?([\d,.]+)\s*([KMB])?/);
  if (!match?.[1]) return undefined;
  const numeric = Number(match[1].replace(/,/g, ""));
  if (!Number.isFinite(numeric)) return undefined;
  const multiplier = match[2] === "K" ? 1_000 : match[2] === "M" ? 1_000_000 : match[2] === "B" ? 1_000_000_000 : 1;
  return numeric * multiplier;
}

async function fetchLimitFromMeta(userId: string): Promise<MessagingLimitSnapshot> {
  const { phoneNumberId, accessToken } = await getCredentials(userId, {
    allowEnvFallback: false,
  });
  const response = await fetch(
    `${GRAPH_BASE}/${encodeURIComponent(phoneNumberId)}?fields=whatsapp_business_manager_messaging_limit,messaging_limit_tier`,
    { headers: { Authorization: `Bearer ${accessToken}` } },
  );
  const payload = await response.json() as {
    whatsapp_business_manager_messaging_limit?: string;
    messaging_limit_tier?: string;
    error?: { message?: string };
  };
  if (!response.ok || payload.error) {
    throw new Error(payload.error?.message ?? `Meta phone number lookup failed (${response.status})`);
  }

  const tier =
    payload.whatsapp_business_manager_messaging_limit ??
    payload.messaging_limit_tier;
  const limit = parseMessagingLimitTier(tier);
  const fetchedAt = new Date();
  await UserModel.updateOne(
    { _id: new mongoose.Types.ObjectId(userId) },
    {
      $set: {
        ...(tier ? { whatsappMessagingLimitTier: tier } : {}),
        ...(limit === undefined ? {} : { whatsappMessagingLimit: limit }),
        whatsappMessagingLimitFetchedAt: fetchedAt,
      },
    },
  );
  return { tier, limit, fetchedAt };
}

async function getStoredLimit(userId: string): Promise<StoredUserLimit | null> {
  const stored = await UserModel.findById(userId)
    .select("whatsappMessagingLimitTier whatsappMessagingLimit whatsappMessagingLimitFetchedAt timezone")
    .lean();
  if (!stored) return null;
  return {
    whatsappMessagingLimitTier: stored.whatsappMessagingLimitTier,
    whatsappMessagingLimit: stored.whatsappMessagingLimit,
    whatsappMessagingLimitFetchedAt: stored.whatsappMessagingLimitFetchedAt,
    timezone: stored.timezone,
  };
}

export async function getWhatsAppMessagingLimit(userId: string): Promise<MessagingLimitSnapshot> {
  const stored = await getStoredLimit(userId);
  const fetchedAt = stored?.whatsappMessagingLimitFetchedAt;
  if (fetchedAt && Date.now() - fetchedAt.getTime() < REFRESH_INTERVAL_MS) {
    return {
      tier: stored?.whatsappMessagingLimitTier ?? undefined,
      limit: stored?.whatsappMessagingLimit,
      fetchedAt: fetchedAt ?? undefined,
    };
  }

  try {
    return await fetchLimitFromMeta(userId);
  } catch (error) {
    logger.warn(
      { err: error, userId },
      "Unable to refresh WhatsApp messaging limit; using stored limit",
    );
    return {
      tier: stored?.whatsappMessagingLimitTier ?? undefined,
      limit: stored?.whatsappMessagingLimit,
      fetchedAt: fetchedAt ?? undefined,
    };
  }
}

function getTenantDayBounds(timezone: string | undefined): { start: Date; nextStart: Date; timezone: string } {
  const now = new Date();
  let safeTimezone = timezone || "UTC";
  let parts: Record<string, number>;
  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: safeTimezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    parts = Object.fromEntries(
      formatter.formatToParts(now)
        .filter((part) => part.type !== "literal")
        .map((part) => [part.type, Number(part.value)]),
    ) as Record<string, number>;
  } catch {
    safeTimezone = "UTC";
    parts = {
      year: now.getUTCFullYear(),
      month: now.getUTCMonth() + 1,
      day: now.getUTCDate(),
      hour: now.getUTCHours(),
      minute: now.getUTCMinutes(),
      second: now.getUTCSeconds(),
    };
  }

  const localAsUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  const offset = localAsUtc - now.getTime();
  const start = new Date(Date.UTC(parts.year, parts.month - 1, parts.day) - offset);
  const nextStart = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1) - offset);
  return { start, nextStart, timezone: safeTimezone };
}

async function getUniqueOutboundContacts(userId: string, start: Date, nextStart: Date) {
  const sentContactIds = await MessageModel.distinct("contactId", {
    userId: new mongoose.Types.ObjectId(userId),
    direction: "OUTBOUND",
    status: { $in: ["SENT", "DELIVERED", "READ"] },
    $or: [
      { sentAt: { $gte: start, $lt: nextStart } },
      {
        sentAt: { $exists: false },
        createdAt: { $gte: start, $lt: nextStart },
      },
    ],
  });
  return new Set(sentContactIds.map((id) => String(id)));
}

export async function getDailyMessagingUsage(userId: string): Promise<DailyMessagingUsage> {
  const [snapshot, stored] = await Promise.all([
    getWhatsAppMessagingLimit(userId),
    getStoredLimit(userId),
  ]);
  const { start, nextStart, timezone } = getTenantDayBounds(stored?.timezone ?? undefined);
  const usedUniqueContactsToday = (
    await getUniqueOutboundContacts(userId, start, nextStart)
  ).size;
  const limitStatus =
    snapshot.limit === undefined
      ? "UNKNOWN"
      : snapshot.limit === null
        ? "UNLIMITED"
        : "LIMITED";
  const safetyCap =
    snapshot.limit == null ? null : Math.max(1, Math.floor(snapshot.limit * SAFETY_RATIO));

  return {
    usedUniqueContactsToday,
    limitStatus,
    metaLimit: snapshot.limit ?? null,
    safetyCap,
    remainingBeforePause:
      safetyCap === null ? null : Math.max(0, safetyCap - usedUniqueContactsToday),
    safetyPercent: SAFETY_RATIO * 100,
    resetAt: nextStart.toISOString(),
    timezone,
  };
}

async function checkMessagingLimitBeforeSendInternal(
  userId: string,
  contactId: mongoose.Types.ObjectId | string,
): Promise<MessagingLimitCheck> {
  const snapshot = await getWhatsAppMessagingLimit(userId);
  if (snapshot.limit === undefined || snapshot.limit === null) {
    return { allowed: true, uniqueContactsMessagedToday: 0, snapshot };
  }

  const stored = await getStoredLimit(userId);
  const { start, nextStart, timezone } = getTenantDayBounds(stored?.timezone ?? undefined);
  const uniqueOutboundContacts = await getUniqueOutboundContacts(userId, start, nextStart);
  const uniqueContactsMessagedToday = uniqueOutboundContacts.size;
  const contactAlreadyMessagedToday = uniqueOutboundContacts.has(String(contactId));
  const threshold = Math.max(1, Math.floor(snapshot.limit * SAFETY_RATIO));

  if (contactAlreadyMessagedToday || uniqueContactsMessagedToday < threshold) {
    return {
      allowed: true,
      uniqueContactsMessagedToday,
      snapshot,
    };
  }

  return {
    allowed: false,
    uniqueContactsMessagedToday,
    limit: snapshot.limit,
    threshold,
    resumeAt: nextStart,
    timezone,
    snapshot,
  };
}

export async function checkMessagingLimitBeforeSend(
  userId: string,
  contactId: mongoose.Types.ObjectId | string,
): Promise<MessagingLimitCheck> {
  try {
    return await checkMessagingLimitBeforeSendInternal(userId, contactId);
  } catch (error) {
    // A limit lookup failure must not strand a claimed recipient in ACTIVE.
    // The worker will continue with normal provider-side handling and logs the
    // failure for repair instead of silently suppressing tenant sends.
    logger.warn(
      { err: error, userId, contactId: String(contactId) },
      "Messaging limit safeguard unavailable; allowing campaign send",
    );
    return {
      allowed: true,
      uniqueContactsMessagedToday: 0,
      snapshot: {},
    };
  }
}