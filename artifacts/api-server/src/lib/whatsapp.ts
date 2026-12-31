/**
 * Thin wrapper around Meta's WhatsApp Cloud API (Graph API v22.0).
 * Per-user credentials are fetched from the whatsappcredentials collection and
 * decrypted at send time. The shared env-var token is retained only as a fallback.
 */

import { createHash } from "node:crypto";
import { WhatsAppCredentialModel } from "../models/WhatsAppCredential";
import { UserModel } from "../models/User";
import { decryptToken } from "./credentialCrypto";
import { logger } from "./logger";
import { runWithTenant } from "./tenantDatabase";
import { normalizeContactPhone } from "./contactPhone";
import {
  getEcosystemWhatsAppCredentials,
  isProtectedMasterAdminUser,
} from "./protectedMasterAdmin";
import {
  buildOrderDetailsParameters,
  INR_OFFSET,
  type WaPayCreateOrderInput,
  type WaPayOrderAmounts,
} from "./whatsappPayments";

const GRAPH_BASE = "https://graph.facebook.com/v22.0";
const ANALYTICS_GRAPH_BASE = "https://graph.facebook.com/v23.0";
const META_ANALYTICS_LOOKBACK_DAYS = 365;
const META_ANALYTICS_SAFE_LOOKBACK_DAYS = 270;

type UserWhatsAppCredentials = {
  phoneNumberId: string;
  accessToken: string;
  wabaId?: string;
  apiVersion: string;
  appId?: string;
  tenantUserId?: string;
  onboardingType?: string;
};

function graphBaseForApiVersion(apiVersion?: string): string {
  if (!apiVersion) return GRAPH_BASE;
  if (!/^v\d+\.\d+$/.test(apiVersion)) {
    throw new Error("Stored Meta API version is invalid");
  }
  return `https://graph.facebook.com/${apiVersion}`;
}

export class MetaApiError extends Error {
  status: number;
  response: unknown;
  request: { path: string; method: string; body?: unknown };

  constructor(
    message: string,
    status: number,
    response: unknown,
    request: { path: string; method: string; body?: unknown },
  ) {
    super(message);
    this.name = "MetaApiError";
    this.status = status;
    this.response = response;
    this.request = request;
  }
}

type MetaAuthErrorDetails = {
  httpStatus: number;
  code?: number;
  subcode?: number;
  type?: string;
  fbtraceId?: string;
  message?: string;
};

type MetaTokenDiagnosticState = {
  lastLoggedAt: number;
  suppressedOccurrences: number;
};

const META_AUTH_LOG_COOLDOWN_MS = 15 * 60_000;
const recentMetaAuthFailures = new Map<string, MetaTokenDiagnosticState>();

/**
 * Log a Meta token rejection with safe token metadata for troubleshooting.
 * Never log the access token or the app secret. Repeated dashboard polling is
 * collapsed per credential/path so one expired token does not flood logs.
 */
export async function logMetaTokenAuthFailure(input: {
  accessToken: string;
  apiPath: string;
  method: string;
  wabaId?: string;
  tenantUserId?: string;
  error: MetaAuthErrorDetails;
}): Promise<void> {
  const tokenFingerprint = createHash("sha256")
    .update(input.accessToken)
    .digest("hex")
    .slice(0, 16);
  const key = `${tokenFingerprint}:${input.apiPath}`;
  const now = Date.now();
  const prior = recentMetaAuthFailures.get(key);
  if (prior && now - prior.lastLoggedAt < META_AUTH_LOG_COOLDOWN_MS) {
    prior.suppressedOccurrences += 1;
    return;
  }
  recentMetaAuthFailures.set(key, {
    lastLoggedAt: now,
    suppressedOccurrences: prior?.suppressedOccurrences ?? 0,
  });
  if (recentMetaAuthFailures.size > 500) {
    for (const [fingerprint, state] of recentMetaAuthFailures) {
      if (now - state.lastLoggedAt >= META_AUTH_LOG_COOLDOWN_MS) {
        recentMetaAuthFailures.delete(fingerprint);
      }
    }
  }

  const logContext = {
    tenantUserId: input.tenantUserId,
    wabaId: input.wabaId,
    apiPath: input.apiPath,
    method: input.method,
    tokenFingerprint,
    httpStatus: input.error.httpStatus,
    metaCode: input.error.code,
    metaSubcode: input.error.subcode,
    metaType: input.error.type,
    fbtraceId: input.error.fbtraceId,
    metaMessage: input.error.message
      ?.replaceAll(input.accessToken, "[redacted]")
      .slice(0, 400),
    suppressedOccurrences: prior?.suppressedOccurrences ?? 0,
  };

  const appId = process.env.META_APP_ID?.trim();
  const appSecret = process.env.META_APP_SECRET;
  let tokenMetadata: {
    isValid?: boolean;
    appId?: string;
    type?: string;
    expiresAt?: number;
    dataAccessExpiresAt?: number;
    scopes?: string[];
  } | undefined;
  let debugFailure: { httpStatus?: number; metaCode?: number } | undefined;

  if (appId && appSecret) {
    try {
      const params = new URLSearchParams({
        input_token: input.accessToken,
        access_token: `${appId}|${appSecret}`,
      });
      const response = await fetch(
        `https://graph.facebook.com/v23.0/debug_token?${params.toString()}`,
        { signal: AbortSignal.timeout(5_000) },
      );
      const body = await response.json() as {
        data?: {
          is_valid?: boolean;
          app_id?: string;
          type?: string;
          expires_at?: number;
          data_access_expires_at?: number;
          scopes?: string[];
        };
        error?: { code?: number };
      };
      if (response.ok && body.data) {
        tokenMetadata = {
          isValid: body.data.is_valid,
          appId: body.data.app_id,
          type: body.data.type,
          expiresAt: body.data.expires_at,
          dataAccessExpiresAt: body.data.data_access_expires_at,
          scopes: body.data.scopes,
        };
      } else {
        debugFailure = {
          httpStatus: response.status,
          metaCode: body.error?.code,
        };
      }
    } catch {
      debugFailure = {};
    }
  } else {
    debugFailure = {};
  }

  logger.error(
    {
      ...logContext,
      ...(tokenMetadata ? { tokenMetadata } : {}),
      ...(debugFailure ? { tokenDebugUnavailable: debugFailure } : {}),
    },
    "Meta rejected a saved WhatsApp access token",
  );
}

/** Meta Cloud API recipient format: digits only, including the country code. */
export function normalizeWhatsAppPhone(phone: string): string {
  return normalizeContactPhone(phone).slice(1);
}

function maskWhatsAppRecipient(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  return `***${digits.slice(-4)}`;
}

function sanitizeMetaDiagnostic(value?: string): string | undefined {
  if (!value?.trim()) return undefined;
  return value
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\bEA[A-Za-z0-9]{20,}\b/g, "[token redacted]")
    .replace(/\+?\d[\d\s().-]{7,}\d/g, "[phone redacted]")
    .slice(0, 500);
}

/**
 * Subscribe a WABA to this app's webhook events.
 * Meta requires this per connected WABA, including tenant accounts created
 * through Embedded Signup. The call is idempotent.
 */
export async function ensureWhatsAppWebhookSubscription(
  wabaId: string,
  accessToken: string,
  tenantUserId?: string,
  apiVersion?: string,
  allowTokenDebugLookup = true,
): Promise<void> {
  const response = await fetch(`${graphBaseForApiVersion(apiVersion)}/${encodeURIComponent(wabaId)}/subscribed_apps`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({}),
  });
  const raw = await response.text();
  if (!response.ok) {
    let message = raw;
    let metaError: {
      message?: string;
      type?: string;
      code?: number;
      error_subcode?: number;
      fbtrace_id?: string;
    } = {};
    try {
      const parsed = JSON.parse(raw) as { error?: typeof metaError };
      metaError = parsed.error ?? {};
      message = metaError.message ?? raw;
    } catch {
      // Keep the raw response in the error for diagnostics.
    }
    if (metaError.code === 190 && allowTokenDebugLookup) {
      void logMetaTokenAuthFailure({
        accessToken,
        tenantUserId,
        wabaId,
        apiPath: `${encodeURIComponent(wabaId)}/subscribed_apps`,
        method: "POST",
        error: {
          httpStatus: response.status,
          code: metaError.code,
          subcode: metaError.error_subcode,
          type: metaError.type,
          fbtraceId: metaError.fbtrace_id,
          message,
        },
      });
    } else {
      logger.error(
        {
          tenantUserId,
          wabaId,
          apiPath: `${encodeURIComponent(wabaId)}/subscribed_apps`,
          method: "POST",
          httpStatus: response.status,
          metaCode: metaError.code,
          metaSubcode: metaError.error_subcode,
          metaType: metaError.type,
          fbtraceId: metaError.fbtrace_id,
          metaMessage: sanitizeMetaDiagnostic(message),
        },
        "Meta webhook subscription failed",
      );
    }
    throw new Error(`Meta webhook subscription failed (${response.status}): ${message}`);
  }
}

/**
 * Repair webhook subscriptions for tenant accounts that were connected before
 * per-WABA subscription was added to Embedded Signup. Each operation is
 * isolated so one invalid or disconnected tenant does not block server start.
 */
export async function ensureTenantWebhookSubscriptions(): Promise<void> {
  const users = await UserModel.find({
    metaWabaConnected: true,
    metaWabaId: { $exists: true, $ne: null },
    accountType: { $ne: "sub_user" },
  })
    .select("_id metaWabaId")
    .lean();

  const results = await Promise.allSettled(
    users.map(async (user) => {
      const userId = String(user._id);
      const credential = await runWithTenant(userId, () =>
        WhatsAppCredentialModel.findOne({ userId: user._id })
          .select("wabaId +accessTokenEncrypted apiVersion onboardingType")
          .lean(),
      );

      if (!credential) {
        throw new Error("Encrypted WhatsApp credential not found");
      }

      const accessToken = decryptToken(credential.accessTokenEncrypted);
      await ensureWhatsAppWebhookSubscription(
        String(credential.wabaId ?? user.metaWabaId),
        accessToken,
        userId,
        credential.apiVersion,
        credential.onboardingType !== "manual",
      );
      return userId;
    }),
  );

  const failed = results.filter(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failed.length > 0) {
    logger.warn(
      {
        tenantCount: users.length,
        repairedCount: results.length - failed.length,
        failedCount: failed.length,
        errors: failed.slice(0, 5).map((result) =>
          result.reason instanceof Error ? result.reason.message : String(result.reason),
        ),
      },
      "Some tenant WhatsApp webhook subscriptions could not be repaired",
    );
  } else if (users.length > 0) {
    logger.info(
      { tenantCount: users.length },
      "Tenant WhatsApp webhook subscriptions confirmed",
    );
  }
}

/**
 * Ensure the ecosystem WABA is subscribed to this app's webhook events.
 * The operation is idempotent and only applies to the protected operator's
 * deployment-level WABA; ordinary tenant connections are never affected.
 */
export async function ensureEcosystemWebhookSubscription(): Promise<void> {
  const { wabaId, accessToken } = getEcosystemWhatsAppCredentials();
  await ensureWhatsAppWebhookSubscription(wabaId, accessToken);
}

/**
 * Perform a Graph API request with an explicit access token.
 * Used by all tenant-scoped WhatsApp operations.
 */
async function graphFetchWithCreds<T>(
  path: string,
  accessToken: string,
  options: RequestInit = {},
  graphBase = GRAPH_BASE,
  authFailureContext: {
    tenantUserId?: string;
    wabaId?: string;
    allowTokenDebugLookup?: boolean;
  } = {},
): Promise<T> {
  const url = `${graphBase}${path}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      ...(options.headers ?? {}),
    },
  });

  const rawText = await res.text();
  let data: T & {
    error?: {
      message?: string;
      type?: string;
      code?: number;
      error_subcode?: number;
      fbtrace_id?: string;
      error_data?: {
        details?: string;
      };
    };
  };
  try {
    data = JSON.parse(rawText) as typeof data;
  } catch {
    throw new Error(`Meta API HTTP ${res.status} — non-JSON body: ${rawText}`);
  }

  if (!res.ok) {
    const e = data.error ?? {};
    const safeMetaMessage = e.message?.replaceAll(accessToken, "[credential redacted]");
    const safeMetaDetails = e.error_data?.details?.replaceAll(accessToken, "[credential redacted]");
    if (e.message && safeMetaMessage) e.message = safeMetaMessage;
    if (e.code === 190 && authFailureContext.allowTokenDebugLookup !== false) {
      void logMetaTokenAuthFailure({
        accessToken,
        tenantUserId: authFailureContext.tenantUserId,
        wabaId: authFailureContext.wabaId,
        apiPath: path,
        method: options.method ?? "GET",
        error: {
          httpStatus: res.status,
          code: e.code,
          subcode: e.error_subcode,
          type: e.type,
          fbtraceId: e.fbtrace_id,
          message: safeMetaMessage,
        },
      });
    } else {
      logger.error(
        {
          tenantUserId: authFailureContext.tenantUserId,
          httpStatus: res.status,
          apiPath: path,
          method: options.method ?? "GET",
          metaCode: e.code,
          metaSubcode: e.error_subcode,
          metaType: e.type,
          fbtraceId: e.fbtrace_id,
          metaMessage: safeMetaMessage?.slice(0, 400),
          metaDetails: safeMetaDetails?.slice(0, 400),
        },
        "Meta Graph API request failed",
      );
    }
    throw new MetaApiError(
      `Meta API HTTP ${res.status} | code=${e.code ?? "-"} subcode=${e.error_subcode ?? "-"} ` +
      `type=${e.type ?? "-"} fbtrace=${e.fbtrace_id ?? "-"} | ` +
      `${safeMetaMessage ?? rawText.replaceAll(accessToken, "[credential redacted]")}` +
      `${safeMetaDetails ? ` | details=${safeMetaDetails.slice(0, 400)}` : ""}`,
      res.status,
      data,
      {
        path,
        method: options.method ?? "GET",
        body: typeof options.body === "string" ? JSON.parse(options.body) : undefined,
      },
    );
  }
  return data;
}

function graphFetchWithUserCredentials<T>(
  path: string,
  credentials: UserWhatsAppCredentials,
  options: RequestInit = {},
  graphBaseOverride?: string,
): Promise<T> {
  return graphFetchWithCreds<T>(
    path,
    credentials.accessToken,
    options,
    graphBaseOverride ?? graphBaseForApiVersion(credentials.apiVersion),
    {
      tenantUserId: credentials.tenantUserId,
      wabaId: credentials.wabaId,
      allowTokenDebugLookup: credentials.onboardingType !== "manual",
    },
  );
}

export type MetaWhatsAppPaymentConfigurationStatus =
  | "Active"
  | "Needs_Connecting"
  | "Needs_Testing";

export interface MetaWhatsAppPaymentConfiguration {
  configurationName: string;
  providerName: string | null;
  status: MetaWhatsAppPaymentConfigurationStatus | null;
  providerMid: string | null;
  updatedTimestamp: number | null;
}

function normalizePaymentConfigurationStatus(
  value: unknown,
): MetaWhatsAppPaymentConfigurationStatus | null {
  const normalized = String(value ?? "")
    .trim()
    .replace(/\s+/g, "_")
    .toLowerCase();
  if (normalized === "active") return "Active";
  if (normalized === "needs_connecting") return "Needs_Connecting";
  if (normalized === "needs_testing") return "Needs_Testing";
  return null;
}

function collectPaymentConfigurationRows(
  value: unknown,
  rows: Record<string, unknown>[] = [],
): Record<string, unknown>[] {
  if (Array.isArray(value)) {
    for (const item of value) collectPaymentConfigurationRows(item, rows);
    return rows;
  }
  if (!value || typeof value !== "object") return rows;

  const record = value as Record<string, unknown>;
  if (
    typeof record.configuration_name === "string" &&
    record.configuration_name.trim()
  ) {
    rows.push(record);
  }
  for (const key of ["data", "payment_configurations"]) {
    if (record[key] !== undefined) {
      collectPaymentConfigurationRows(record[key], rows);
    }
  }
  return rows;
}

function toMetaWhatsAppPaymentConfiguration(
  row: Record<string, unknown>,
): MetaWhatsAppPaymentConfiguration | null {
  if (typeof row.configuration_name !== "string" || !row.configuration_name.trim()) {
    return null;
  }
  return {
    configurationName: row.configuration_name.trim(),
    providerName: typeof row.provider_name === "string"
      ? row.provider_name.trim().toLowerCase()
      : null,
    status: normalizePaymentConfigurationStatus(row.status),
    providerMid: typeof row.provider_mid === "string" ? row.provider_mid : null,
    updatedTimestamp: typeof row.updated_timestamp === "number"
      && Number.isFinite(row.updated_timestamp)
      ? row.updated_timestamp
      : null,
  };
}

function normalizeMetaOAuthUrl(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("Meta did not return a Razorpay authorization link");
  }
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    !(url.hostname === "facebook.com" || url.hostname.endsWith(".facebook.com"))
  ) {
    throw new Error("Meta returned an invalid Razorpay authorization link");
  }
  return url.toString();
}

/**
 * Read payment configurations linked to a tenant WABA. The caller must pass
 * the authenticated user ID; credentials are always resolved in strict mode.
 */
export async function listWhatsAppPaymentConfigurations(
  userId: string,
): Promise<MetaWhatsAppPaymentConfiguration[]> {
  const credentials = await getCredentials(userId, { allowEnvFallback: false });
  if (!credentials.wabaId) throw new Error("WhatsApp Business Account ID is unavailable");

  const result = await graphFetchWithUserCredentials<{ data?: unknown }>(
    `/${encodeURIComponent(credentials.wabaId)}/payment_configurations`,
    credentials,
  );
  const uniqueRows = new Map<string, MetaWhatsAppPaymentConfiguration>();
  for (const row of collectPaymentConfigurationRows(result)) {
    const configuration = toMetaWhatsAppPaymentConfiguration(row);
    if (configuration) uniqueRows.set(configuration.configurationName, configuration);
  }
  return [...uniqueRows.values()];
}

export async function getWhatsAppPaymentConfiguration(
  userId: string,
  configurationName: string,
): Promise<MetaWhatsAppPaymentConfiguration | null> {
  const credentials = await getCredentials(userId, { allowEnvFallback: false });
  if (!credentials.wabaId) throw new Error("WhatsApp Business Account ID is unavailable");

  let result: { data?: unknown };
  try {
    result = await graphFetchWithUserCredentials<{ data?: unknown }>(
      `/${encodeURIComponent(credentials.wabaId)}/payment_configuration/${encodeURIComponent(configurationName)}`,
      credentials,
    );
  } catch (error) {
    // Meta may use HTTP 400, rather than 404, for a configuration name that
    // does not exist. Treat those lookup misses as absent; other errors remain
    // visible to the caller.
    if (error instanceof MetaApiError && [400, 404].includes(error.status)) {
      return null;
    }
    throw error;
  }
  const row = collectPaymentConfigurationRows(result).find(
    (entry) => entry.configuration_name === configurationName,
  );
  return row ? toMetaWhatsAppPaymentConfiguration(row) : null;
}

export async function createWhatsAppRazorpayPaymentConfiguration(input: {
  userId: string;
  configurationName: string;
  redirectUrl: string;
}): Promise<{ authorizationUrl: string | null; expiresAt: number | null }> {
  const credentials = await getCredentials(input.userId, { allowEnvFallback: false });
  if (!credentials.wabaId) throw new Error("WhatsApp Business Account ID is unavailable");
  const result = await graphFetchWithUserCredentials<{
    success?: boolean;
    oauth_url?: string;
    expiration?: number;
  }>(
    `/${encodeURIComponent(credentials.wabaId)}/payment_configuration`,
    credentials,
    {
      method: "POST",
      body: JSON.stringify({
        configuration_name: input.configurationName,
        provider_name: "razorpay",
        redirect_url: input.redirectUrl,
      }),
    },
  );
  if (result.success !== true) {
    throw new Error("Meta did not create the Razorpay payment configuration");
  }
  return {
    authorizationUrl: result.oauth_url
      ? normalizeMetaOAuthUrl(result.oauth_url)
      : null,
    expiresAt: typeof result.expiration === "number" && Number.isFinite(result.expiration)
      ? Math.trunc(result.expiration)
      : null,
  };
}

export async function generateWhatsAppRazorpayOAuthLink(input: {
  userId: string;
  configurationName: string;
  redirectUrl: string;
}): Promise<{ authorizationUrl: string; expiresAt: number | null }> {
  const credentials = await getCredentials(input.userId, { allowEnvFallback: false });
  if (!credentials.wabaId) throw new Error("WhatsApp Business Account ID is unavailable");
  const result = await graphFetchWithUserCredentials<{
    oauth_url?: string;
    expiration?: number;
  }>(
    `/${encodeURIComponent(credentials.wabaId)}/generate_payment_configuration_oauth_link`,
    credentials,
    {
      method: "POST",
      body: JSON.stringify({
        configuration_name: input.configurationName,
        redirect_url: input.redirectUrl,
      }),
    },
  );
  return {
    authorizationUrl: normalizeMetaOAuthUrl(result.oauth_url),
    expiresAt: typeof result.expiration === "number" && Number.isFinite(result.expiration)
      ? Math.trunc(result.expiration)
      : null,
  };
}

/**
 * Fetch per-user WhatsApp credentials from the whatsappcredentials collection.
 * Falls back to the shared env-var token if no record is found, but always logs
 * a warning when the fallback fires — a fallback send uses Airavata's own number
 * and token, which bills the wrong account.
 */
export async function getCredentials(
  userId: string,
  options: { allowEnvFallback?: boolean } = {},
): Promise<UserWhatsAppCredentials> {
  const allowEnvFallback = options.allowEnvFallback ?? true;

  // The protected operator account uses the deployment's ecosystem
  // credentials directly and never depends on Embedded Signup.
  const owner = await UserModel.findById(userId)
    .select("email isProtectedMasterAdmin")
    .lean();
  if (isProtectedMasterAdminUser(owner)) {
    const credentials = getEcosystemWhatsAppCredentials();
    logger.info(
      { userId, wabaId: credentials.wabaId, phoneNumberId: credentials.phoneNumberId },
      "[getCredentials] Using ecosystem WhatsApp credentials for protected Master Admin account",
    );
    return {
      ...credentials,
      apiVersion: "v22.0",
      tenantUserId: userId,
      onboardingType: "ecosystem",
    };
  }

  try {
    // Do not rely on the caller's ambient AsyncLocalStorage context. Some
    // Express middleware chains resume after an async boundary, so explicitly
    // enter this user's tenant before reading the encrypted credential.
    const cred = await runWithTenant(userId, () =>
      WhatsAppCredentialModel.findOne({ userId })
        .select("+accessTokenEncrypted")
        .lean(),
    );
    if (cred) {
      const accessToken = decryptToken(cred.accessTokenEncrypted);
      return {
        phoneNumberId: cred.phoneNumberId,
        accessToken,
        wabaId: cred.wabaId,
        apiVersion: cred.apiVersion ?? "v22.0",
        appId: cred.appId ?? undefined,
        tenantUserId: userId,
        onboardingType: cred.onboardingType ?? "embedded",
      };
    }
  } catch (err) {
    if (!allowEnvFallback) {
      logger.error(
        {
          userId,
          reason: err instanceof Error ? err.message : String(err),
        },
        "[getCredentials] Failed to read tenant WhatsApp credentials",
      );
      throw new Error("Stored WhatsApp credentials could not be read");
    }
    logger.warn({ userId, err }, "[getCredentials] Failed to read/decrypt whatsappcredentials — falling back to shared env token");
  }

  if (!allowEnvFallback) {
    throw new Error("WhatsApp is not connected for this account");
  }

  // ── Env-var fallback ──────────────────────────────────────────────────────
  const phoneNumberId = process.env["META_PHONE_NUMBER_ID"];
  const accessToken = process.env["META_ACCESS_TOKEN"];
  if (!phoneNumberId || !accessToken) {
    throw new Error(
      `No WhatsApp credentials found for userId=${userId} and shared env credentials are also missing. ` +
      "Connect WhatsApp in Settings or set META_PHONE_NUMBER_ID and META_ACCESS_TOKEN.",
    );
  }
  logger.warn(
    { userId },
    "[getCredentials] No whatsappcredentials record found for user — falling back to shared env token. " +
    "This sends under Airavata's own WhatsApp number and bills the wrong account.",
  );
  return {
    phoneNumberId,
    accessToken,
    apiVersion: "v22.0",
    tenantUserId: userId,
    onboardingType: "ecosystem",
  };
}

export interface MetaMessagingAnalytics {
  sent: number;
  delivered: number;
  received: number;
  start: number;
  end: number;
  lookbackDays: number;
}

export interface MetaBillingInsights {
  sent: number;
  delivered: number;
  received: number;
  totalMessages: number;
  totalCharges: number;
  currency: string | null;
  chargesAvailable: boolean;
  chargesUnavailableReason: string | null;
  categories: Array<{
    category: string;
    pricingType: string | null;
    messages: number;
    charges: number;
    currency: string | null;
  }>;
  daily: Array<{
    start: number;
    end: number;
    sent: number;
    delivered: number;
    received: number;
    messages: number;
    charges: number;
  }>;
  start: number;
  end: number;
  rangeDays: number;
}

/**
 * Fetch account-level messaging analytics for a connected tenant WABA.
 * Pricing analytics are optional and should only be requested for tenants
 * entitled to see Meta-direct billing details.
 */
export async function getMetaBillingInsights(
  userId: string,
  rangeDays: 7 | 30,
  now = Date.now(),
  includePricing = true,
): Promise<MetaBillingInsights> {
  const credentials = await getCredentials(userId, { allowEnvFallback: false });
  if (!credentials.wabaId) {
    throw new Error("Stored WhatsApp credentials are missing a WABA ID");
  }

  const end = Math.floor(now / 1000);
  const start = Math.floor((now - rangeDays * 24 * 60 * 60 * 1000) / 1000);
  const wabaPath = encodeURIComponent(credentials.wabaId);

  const [messaging, inboundMessaging] = await Promise.all([
    graphFetchWithUserCredentials<{
      analytics?: {
        data_points?: Array<{ start?: number; end?: number; sent?: number; delivered?: number; received?: number }>;
      };
    }>(
      `/${wabaPath}?${new URLSearchParams({
        fields: `analytics.start(${start}).end(${end}).granularity(DAY)`,
      }).toString()}`,
      credentials,
      {},
      ANALYTICS_GRAPH_BASE,
    ),
    graphFetchWithUserCredentials<{
      analytics?: {
        data_points?: Array<{ start?: number; end?: number; received?: number }>;
      };
    }>(
      `/${wabaPath}?${new URLSearchParams({
        fields: `analytics.start(${start}).end(${end}).granularity(DAY).product_types(100)`,
      }).toString()}`,
      credentials,
      {},
      ANALYTICS_GRAPH_BASE,
    ),
  ]);

  type PricingPoint = {
    start?: number;
    end?: number;
    volume?: number;
    cost?: number;
    pricing_category?: string;
    pricing_type?: string;
    country?: string;
    currency?: string;
  };
  let pricingPoints: PricingPoint[] = [];
  let chargesUnavailableReason: string | null = null;
  if (includePricing) {
    const pricingFields = (metricType: "VOLUME" | "COST") =>
      `pricing_analytics.start(${start}).end(${end}).granularity(DAILY).dimensions(PRICING_CATEGORY,PRICING_TYPE,COUNTRY).metric_types(${metricType})`;
    const requestPricing = async (metricType: "VOLUME" | "COST") =>
      graphFetchWithUserCredentials<{
        pricing_analytics?: { data?: Array<{ data_points?: PricingPoint[] }> };
      }>(
        `/${wabaPath}?${new URLSearchParams({ fields: pricingFields(metricType) }).toString()}`,
        credentials,
        {},
        ANALYTICS_GRAPH_BASE,
      );
    const [volumeResult, costResult] = await Promise.allSettled([
      requestPricing("VOLUME"),
      requestPricing("COST"),
    ]);
    const rowsByKey = new Map<string, PricingPoint>();
    const pointsFrom = (response: {
      pricing_analytics?: { data?: Array<{ data_points?: PricingPoint[] }> };
    }) => response.pricing_analytics?.data?.flatMap((item) => item.data_points ?? []) ?? [];
    const pointKey = (point: PricingPoint) => [
      point.start ?? "",
      point.end ?? "",
      point.country ?? "",
      point.pricing_category ?? "",
      point.pricing_type ?? "",
    ].join(":");
    if (volumeResult.status === "fulfilled") {
      for (const point of pointsFrom(volumeResult.value)) {
        rowsByKey.set(pointKey(point), point);
      }
    } else {
      logger.warn({ err: volumeResult.reason, userId }, "Meta pricing volumes unavailable");
    }
    if (costResult.status === "fulfilled") {
      for (const point of pointsFrom(costResult.value)) {
        const key = pointKey(point);
        const existing = rowsByKey.get(key);
        rowsByKey.set(key, {
          ...existing,
          ...point,
          volume: point.volume ?? existing?.volume,
          cost: point.cost ?? existing?.cost,
          currency: point.currency ?? existing?.currency,
        });
      }
    } else {
      if (costResult.reason instanceof MetaApiError) {
        const response = costResult.reason.response as { error?: { error_user_msg?: unknown } } | null;
        if (typeof response?.error?.error_user_msg === "string") {
          chargesUnavailableReason = response.error.error_user_msg;
        }
      }
      logger.warn({ err: costResult.reason, userId }, "Meta pricing costs unavailable");
    }
    pricingPoints = [...rowsByKey.values()];
    logger.info(
      {
        userId,
        pricingRows: pricingPoints.length,
        pricedMessages: pricingPoints.reduce((total, point) => total + (point.volume ?? 0), 0),
        chargesAvailable: pricingPoints.some((point) => typeof point.cost === "number"),
      },
      "Loaded Meta WhatsApp pricing analytics",
    );
  }

  const messagingPoints = messaging.analytics?.data_points ?? [];
  const categoryMap = new Map<string, {
    category: string;
    pricingType: string | null;
    messages: number;
    charges: number;
    currency: string | null;
  }>();

  for (const point of pricingPoints) {
    const category = point.pricing_category || "UNKNOWN";
    const pricingType = point.pricing_type || null;
    const key = `${category}:${pricingType ?? "UNKNOWN"}`;
    const current = categoryMap.get(key) ?? {
      category,
      pricingType,
      messages: 0,
      charges: 0,
      currency: point.currency ?? null,
    };
    current.messages += point.volume ?? 0;
    current.charges += point.cost ?? 0;
    if (!current.currency && point.currency) current.currency = point.currency;
    categoryMap.set(key, current);
  }

  const totalCharges = pricingPoints.reduce((total, point) => total + (point.cost ?? 0), 0);
  const currencies = [...new Set([
    ...pricingPoints.map((point) => point.currency),
  ].filter(Boolean))];
  const dailyMap = new Map<number, {
    start: number;
    end: number;
    sent: number;
    delivered: number;
    received: number;
    messages: number;
    charges: number;
  }>();
  const getDaily = (startValue: number, endValue: number) => {
    const current = dailyMap.get(startValue) ?? {
      start: startValue,
      end: endValue,
      sent: 0,
      delivered: 0,
      received: 0,
      messages: 0,
      charges: 0,
    };
    dailyMap.set(startValue, current);
    return current;
  };
  for (const point of messagingPoints) {
    if (typeof point.start === "number") {
      const dailyPoint = getDaily(point.start, point.end ?? point.start);
      dailyPoint.sent += point.sent ?? 0;
      dailyPoint.delivered += point.delivered ?? 0;
    }
  }
  for (const point of inboundMessaging.analytics?.data_points ?? []) {
    if (typeof point.start === "number") {
      getDaily(point.start, point.end ?? point.start).received += point.received ?? 0;
    }
  }
  for (const point of pricingPoints) {
    if (typeof point.start === "number") {
      const dailyPoint = getDaily(point.start, point.end ?? point.start);
      dailyPoint.messages += point.volume ?? 0;
      dailyPoint.charges += point.cost ?? 0;
    }
  }

  return {
    sent: messagingPoints.reduce((total, point) => total + (point.sent ?? 0), 0),
    delivered: messagingPoints.reduce((total, point) => total + (point.delivered ?? 0), 0),
    received: inboundMessaging.analytics?.data_points?.reduce(
      (total, point) => total + (point.received ?? 0),
      0,
    ) ?? 0,
    totalMessages: pricingPoints.reduce((total, point) => total + (point.volume ?? 0), 0),
    totalCharges,
    currency: currencies.length === 1 ? currencies[0]! : null,
    chargesAvailable: pricingPoints.some((point) => typeof point.cost === "number"),
    chargesUnavailableReason,
    categories: [...categoryMap.values()]
      .sort((a, b) => b.messages - a.messages),
    daily: [...dailyMap.values()].sort((a, b) => a.start - b.start),
    start,
    end,
    rangeDays,
  };
}

/**
 * Fetch Meta's authoritative messaging totals for the connected user's WABA.
 *
 * Meta's messaging analytics exposes sent, delivered, and received totals.
 * Read and failed message totals are not part of this endpoint, so those
 * remain derived from the per-message status webhooks stored in the tenant
 * database.
 */
export async function getMetaMessagingAnalytics(
  userId: string,
  now = Date.now(),
): Promise<MetaMessagingAnalytics> {
  const credentials = await getCredentials(userId, { allowEnvFallback: false });
  const wabaId = credentials.wabaId;
  if (!wabaId) {
    throw new Error("Stored WhatsApp credentials are missing a WABA ID");
  }

  const end = Math.floor(now / 1000);
  const fetchAnalytics = async (productType?: number) => {
    const lookbackOptions = [META_ANALYTICS_LOOKBACK_DAYS, META_ANALYTICS_SAFE_LOOKBACK_DAYS];
    let lastError: unknown;

    for (const lookbackDays of lookbackOptions) {
      const start = Math.floor(
        (now - lookbackDays * 24 * 60 * 60 * 1000) / 1000,
      );
      const fields = [
        `analytics.start(${start})`,
        `.end(${end})`,
        ".granularity(DAY)",
        ...(productType === undefined ? [] : [`.product_types(${productType})`]),
      ].join("");
      const params = new URLSearchParams({ fields });

      try {
        const result = await graphFetchWithUserCredentials<{
          analytics?: {
            data_points?: Array<{
              sent?: number;
              delivered?: number;
              received?: number;
            }>;
          };
        }>(
          `/${encodeURIComponent(wabaId)}?${params.toString()}`,
          credentials,
          {},
          ANALYTICS_GRAPH_BASE,
        );

        const dataPoints = result.analytics?.data_points;
        if (!Array.isArray(dataPoints)) {
          throw new Error("Meta returned no messaging analytics data points");
        }
        return { dataPoints, start, lookbackDays };
      } catch (error) {
        lastError = error;
        if (!(error instanceof Error) || !error.message.includes("subcode=2388336")) {
          throw error;
        }
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error("Meta messaging analytics request failed");
  };

  const [outboundAnalytics, inboundAnalytics] = await Promise.all([
    fetchAnalytics(),
    // Meta product type 100 represents incoming messages from WhatsApp users.
    fetchAnalytics(100),
  ]);
  const outboundDataPoints = outboundAnalytics.dataPoints;
  const inboundDataPoints = inboundAnalytics.dataPoints;
  const lookbackDays = Math.min(outboundAnalytics.lookbackDays, inboundAnalytics.lookbackDays);

  return {
    sent: outboundDataPoints.reduce((total, point) => total + (point.sent ?? 0), 0),
    delivered: outboundDataPoints.reduce((total, point) => total + (point.delivered ?? 0), 0),
    received: inboundDataPoints.reduce((total, point) => total + (point.received ?? 0), 0),
    start: Math.min(outboundAnalytics.start, inboundAnalytics.start),
    end,
    lookbackDays,
  };
}

/** Extract variable indices from a template body string, e.g. "Hi {{1}}, your OTP is {{2}}" → [1, 2] */
function extractVariableIndices(text: string): number[] {
  const matches = [...text.matchAll(/\{\{(\d+)\}\}/g)];
  return [...new Set(matches.map((m) => parseInt(m[1]!, 10)))].sort((a, b) => a - b);
}

// ── Types ──────────────────────────────────────────────────────────────────────

export type TemplateCategory = "MARKETING" | "UTILITY" | "AUTHENTICATION";
export type HeaderType = "NONE" | "TEXT" | "IMAGE" | "VIDEO" | "DOCUMENT";
export type OtpType = "COPY_CODE" | "ONE_TAP" | "ZERO_TAP";

export interface FlowButtonParams {
  /** Meta-assigned flow ID (our DB's metaFlowId) */
  flowId: string;
  /** Button label shown in WhatsApp */
  text: string;
  /** First screen to open — must match the sanitized screen ID sent to Meta */
  navigateScreen: string;
}

export interface CtaButtonParam {
  type: "URL" | "PHONE_NUMBER";
  text: string;
  /** URL for type=URL, E.164 phone for type=PHONE_NUMBER */
  value: string;
}

export type CarouselButtonParam =
  | { type: "QUICK_REPLY"; text: string }
  | { type: "URL"; text: string; value: string }
  | { type: "PHONE_NUMBER"; text: string; value: string };

export interface CarouselCardParam {
  format: "IMAGE" | "VIDEO";
  headerHandle: string;
  body?: string;
  buttons?: CarouselButtonParam[];
}

export interface CreateTemplateParams {
  name: string;
  category: TemplateCategory;
  language: string;
  headerType: HeaderType;
  headerContent?: string;
  /** Required for MARKETING/UTILITY; omit for AUTHENTICATION (Meta fills it in) */
  body?: string;
  footer?: string;
  /** Ordered sample values for body variables {{1}}, {{2}}, … */
  bodySamples?: string[];
  /** Sample value for a text header variable {{1}} */
  headerSample?: string;
  carouselCards?: CarouselCardParam[];
  /** Attach a WhatsApp Flow as a CTA button */
  flowButton?: FlowButtonParams;
  /** Up to 3 quick-reply button labels (mutually exclusive with ctaButtons / flowButton) */
  quickReplies?: string[];
  /** Up to 2 CTA buttons: URL and/or PHONE_NUMBER (mutually exclusive with quickReplies / flowButton) */
  ctaButtons?: CtaButtonParam[];
  // ── AUTHENTICATION-only fields ──────────────────────────────────────────────
  /** Show "For your security, never share this code." recommendation line */
  addSecurityRecommendation?: boolean;
  /** Minutes until code expires — renders a countdown footer */
  codeExpirationMinutes?: number;
  /** OTP button type: COPY_CODE (copy to clipboard), ONE_TAP (auto-fill), ZERO_TAP (auto-submit) */
  otpType?: OtpType;
  /** Required by Meta for Android ONE_TAP and ZERO_TAP authentication buttons. */
  androidPackageName?: string;
  /** Required by Meta for Android ONE_TAP and ZERO_TAP authentication buttons. */
  androidSignatureHash?: string;
  /** Required acknowledgement for ZERO_TAP authentication buttons. */
  zeroTapTermsAccepted?: boolean;
}

export interface MetaTemplateRecord {
  id: string;
  name: string;
  status: string;
  category: string;
  language: string;
  components?: Array<Record<string, unknown>>;
}

// ── Template operations ────────────────────────────────────────────────────────

/** Submit a new template to Meta for review. */
export async function createMetaTemplate(params: CreateTemplateParams, userId: string) {
  const credentials = await getCredentials(userId, { allowEnvFallback: false });
  if (!credentials.wabaId) {
    throw new Error("Stored WhatsApp credentials are missing a WABA ID");
  }
  const { wabaId } = credentials;

  // ── Authentication templates use a completely different payload structure ──
  // The BODY component must NOT contain `text`; Meta fills the body automatically.
  if (params.category === "AUTHENTICATION") {
    return buildAndSubmitAuthTemplate(params, credentials);
  }

  // ── MARKETING / UTILITY ───────────────────────────────────────────────────
  if (!params.body) throw new Error("body is required for MARKETING and UTILITY templates");

  type Component = {
    type: string;
    format?: string;
    text?: string;
    example?: { header_text?: string[]; header_handle?: string[] };
  };
  const components: Component[] = [];

  if (params.carouselCards?.length) {
    if (params.category !== "MARKETING") {
      throw new Error("Media card carousel templates are only available for MARKETING");
    }
    if (params.carouselCards.length < 2 || params.carouselCards.length > 10) {
      throw new Error("Carousel templates require between 2 and 10 cards");
    }
    if (params.carouselCards.some((card) => card.format !== "IMAGE" && card.format !== "VIDEO")) {
      throw new Error("Carousel card format must be IMAGE or VIDEO");
    }
  }

  if (params.headerType !== "NONE") {
    const headerComp: Component = {
      type: "HEADER",
      format: params.headerType,
      ...(params.headerType === "TEXT" && params.headerContent ? { text: params.headerContent } : {}),
    };
    const headerHasVars =
      params.headerType === "TEXT" && params.headerContent
        ? /\{\{\d+\}\}/.test(params.headerContent)
        : false;
    if (headerHasVars && params.headerSample) {
      headerComp.example = { header_text: [params.headerSample] };
    }
    if (params.headerType !== "TEXT" && params.headerContent) {
      headerComp.example = { header_handle: [params.headerContent] };
    }
    components.push(headerComp);
  }

  const varIndices = extractVariableIndices(params.body);
  const bodyComponent: Component & { example?: { body_text: string[][] } } = {
    type: "BODY",
    text: params.body,
  };
  if (varIndices.length > 0) {
    const sampleValues = varIndices.map((i, pos) =>
      params.bodySamples?.[pos]?.trim() || `sample_value_${i}`,
    );
    bodyComponent.example = { body_text: [sampleValues] };
  }
  components.push(bodyComponent);

  if (params.carouselCards?.length) {
    components.push({
      type: "carousel",
      cards: params.carouselCards.map((card) => {
        const cardComponents: Array<Record<string, unknown>> = [{
          type: "header",
          format: card.format.toLowerCase(),
          example: { header_handle: [card.headerHandle] },
        }];
        if (card.body?.trim()) cardComponents.push({ type: "body", text: card.body.trim() });
        if (card.buttons?.length) {
          cardComponents.push({
            type: "buttons",
            buttons: card.buttons.map((button) => {
              if (button.type === "QUICK_REPLY") return { type: "quick_reply", text: button.text };
              if (button.type === "URL") return { type: "url", text: button.text, url: button.value };
              return { type: "phone_number", text: button.text, phone_number: button.value };
            }),
          });
        }
        return { components: cardComponents };
      }),
    } as unknown as Component);
  } else if (params.footer) {
    components.push({ type: "FOOTER", text: params.footer });
  }

  // ── Buttons — only one mode can be active (flow / quick-reply / cta) ─────────
  if (params.carouselCards?.length) {
    // Carousel card buttons are configured per card; this first version keeps
    // the shared template-level button controls out of carousel payloads.
  } else if (params.flowButton) {
    components.push({
      type: "BUTTONS",
      buttons: [
        {
          type: "FLOW",
          text: params.flowButton.text,
          flow_id: params.flowButton.flowId,
          navigate_screen: params.flowButton.navigateScreen,
          flow_action: "navigate",
        },
      ],
    } as unknown as Component);
  } else if (params.quickReplies && params.quickReplies.length > 0) {
    components.push({
      type: "BUTTONS",
      buttons: params.quickReplies.slice(0, 3).map((text) => ({
        type: "QUICK_REPLY",
        text: text.slice(0, 25),
      })),
    } as unknown as Component);
  } else if (params.ctaButtons && params.ctaButtons.length > 0) {
    components.push({
      type: "BUTTONS",
      buttons: params.ctaButtons.slice(0, 2).map((btn) =>
        btn.type === "URL"
          ? { type: "URL", text: btn.text.slice(0, 25), url: btn.value }
          : { type: "PHONE_NUMBER", text: btn.text.slice(0, 25), phone_number: btn.value },
      ),
    } as unknown as Component);
  }

  const payload = {
    name: params.name,
    category: params.category,
    language: params.language,
    components,
  };

  const endpoint = `${graphBaseForApiVersion(credentials.apiVersion)}/${wabaId}/message_templates`;
  console.info(
    "[template] PRE-REQUEST\n" +
    `  URL   : ${endpoint}\n` +
    `  WABA  : ${wabaId}\n` +
    `  Body  : ${JSON.stringify(payload)}`,
  );

  const result = await graphFetchWithUserCredentials<{ id: string; status: string }>(
    `/${wabaId}/message_templates`,
    credentials,
    { method: "POST", body: JSON.stringify(payload) },
  );

  console.info("[template] Meta response:", JSON.stringify(result));
  return result;
}

/** Build and submit an Authentication (OTP) template to Meta. */
async function buildAndSubmitAuthTemplate(
  params: CreateTemplateParams,
  credentials: UserWhatsAppCredentials,
) {
  const { wabaId } = credentials;
  if (!wabaId) throw new Error("Stored WhatsApp credentials are missing a WABA ID");
  type AuthComponent =
    | { type: "body"; add_security_recommendation?: boolean }
    | { type: "footer"; code_expiration_minutes: number }
    | {
        type: "buttons";
        buttons: Array<{
          type: "otp";
          otp_type: "copy_code" | "one_tap" | "zero_tap";
          text: string;
          autofill_text?: string;
          supported_apps?: Array<{ package_name: string; signature_hash: string }>;
          zero_tap_terms_accepted?: true;
        }>;
      };

  const components: AuthComponent[] = [];

  // BODY — set add_security_recommendation if requested (omit the key otherwise)
  const bodyComp: AuthComponent = { type: "body" };
  if (params.addSecurityRecommendation) {
    (bodyComp as { type: "body"; add_security_recommendation?: boolean }).add_security_recommendation = true;
  }
  components.push(bodyComp);

  // FOOTER — only include when expiration is set
  if (params.codeExpirationMinutes && params.codeExpirationMinutes > 0) {
    components.push({ type: "footer", code_expiration_minutes: params.codeExpirationMinutes });
  }

  // BUTTONS — OTP button is required for Authentication templates
  const otpType: OtpType = params.otpType ?? "COPY_CODE";
  const packageName = params.androidPackageName?.trim();
  const signatureHash = params.androidSignatureHash?.trim();
  if (otpType !== "COPY_CODE") {
    if (!packageName || !/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(packageName) || packageName.length > 224) {
      throw new Error("A valid Android app package name is required for One Tap and Zero Tap");
    }
    if (!signatureHash || !/^[A-Za-z0-9+/=]{11}$/.test(signatureHash)) {
      throw new Error("An 11-character Android signing hash is required for One Tap and Zero Tap");
    }
  }
  if (otpType === "ZERO_TAP" && !params.zeroTapTermsAccepted) {
    throw new Error("Meta Zero-Tap terms must be accepted before creating this template");
  }

  components.push({
    type: "buttons",
    buttons: [{
      type: "otp",
      otp_type: otpType.toLowerCase() as "copy_code" | "one_tap" | "zero_tap",
      text: "Copy Code",
      ...(otpType !== "COPY_CODE" ? {
        autofill_text: "Autofill",
        supported_apps: [{ package_name: packageName!, signature_hash: signatureHash! }],
      } : {}),
      ...(otpType === "ZERO_TAP" ? { zero_tap_terms_accepted: true as const } : {}),
    }],
  });

  const payload = {
    name: params.name,
    category: "authentication",
    language: params.language,
    components,
  };

  const endpoint = `${graphBaseForApiVersion(credentials.apiVersion)}/${wabaId}/message_templates`;
  console.info(
    "[template/auth] PRE-REQUEST\n" +
    `  URL   : ${endpoint}\n` +
    `  WABA  : ${wabaId}\n` +
    `  Body  : ${JSON.stringify(payload)}`,
  );

  const result = await graphFetchWithUserCredentials<{ id: string; status: string }>(
    `/${wabaId}/message_templates`,
    credentials,
    { method: "POST", body: JSON.stringify(payload) },
  );

  console.info("[template/auth] Meta response:", JSON.stringify(result));
  return result;
}

/** Fetch all templates from Meta for this WABA. */
export async function getMetaTemplates(userId: string): Promise<MetaTemplateRecord[]> {
  const credentials = await getCredentials(userId, { allowEnvFallback: false });
  if (!credentials.wabaId) {
    throw new Error("Stored WhatsApp credentials are missing a WABA ID");
  }
  const result = await graphFetchWithUserCredentials<{ data: MetaTemplateRecord[] }>(
    `/${credentials.wabaId}/message_templates?fields=id,name,status,category,language,components`,
    credentials,
  );
  return result.data ?? [];
}

/** Delete a template from Meta by name (affects all languages). */
export async function deleteMetaTemplate(name: string, userId: string): Promise<void> {
  const credentials = await getCredentials(userId, { allowEnvFallback: false });
  if (!credentials.wabaId) {
    throw new Error("Stored WhatsApp credentials are missing a WABA ID");
  }
  await graphFetchWithUserCredentials(
    `/${credentials.wabaId}/message_templates?name=${encodeURIComponent(name)}`,
    credentials,
    { method: "DELETE" },
  );
}

// ── Messaging ─────────────────────────────────────────────────────────────────

/**
 * Upload a media file to Meta and return the media_id.
 * Buffer is uploaded as multipart/form-data to the Cloud API media endpoint.
 */
export async function uploadMedia(
  fileBuffer: Buffer,
  mimeType: string,
  filename: string,
  userId: string,
): Promise<string> {
  const credentials = await getCredentials(userId, {
    allowEnvFallback: false,
  });
  const { phoneNumberId, accessToken, apiVersion } = credentials;

  const form = new FormData();
  form.append("messaging_product", "whatsapp");
  form.append("type", mimeType);
  const fileBytes = new Uint8Array(fileBuffer.byteLength);
  fileBytes.set(fileBuffer);
  form.append(
    "file",
    new Blob([fileBytes.buffer], { type: mimeType }),
    filename,
  );

  const res = await fetch(`${graphBaseForApiVersion(apiVersion)}/${phoneNumberId}/media`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}` },
    body: form,
  });
  const data = (await res.json()) as { id?: string; error?: { message?: string } };
  if (!res.ok || !data.id) {
    throw new Error(`Media upload failed: ${data.error?.message ?? JSON.stringify(data)}`);
  }
  return data.id;
}

/**
 * Re-upload a template's approved sample asset through the phone-number media
 * endpoint so a template message can use a fresh, provider-owned media ID.
 * Template review handles and signed example URLs are not durable message IDs.
 */
export async function uploadTemplateSampleForMessage(
  sampleUrl: string,
  headerType: "IMAGE" | "VIDEO" | "DOCUMENT",
  userId: string,
): Promise<string> {
  const response = await fetch(sampleUrl);
  if (!response.ok) {
    throw new Error(`Template header sample could not be downloaded (HTTP ${response.status})`);
  }

  const responseMimeType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const fallbackMimeType =
    headerType === "DOCUMENT"
      ? "application/pdf"
      : headerType === "VIDEO"
        ? "video/mp4"
        : "image/jpeg";
  // Signed Meta sample URLs occasionally return application/octet-stream even
  // when the asset is a PDF. Do not upload that generic MIME type: WhatsApp
  // only guarantees delivery for its supported document MIME types.
  const mimeType =
    responseMimeType && responseMimeType !== "application/octet-stream"
      ? responseMimeType
      : fallbackMimeType;
  const extension =
    headerType === "DOCUMENT" ? "pdf" : headerType === "VIDEO" ? "mp4" : "jpg";
  const buffer = Buffer.from(await response.arrayBuffer());
  logger.info(
    {
      userId,
      headerType,
      mimeType,
      byteLength: buffer.byteLength,
      sourceMimeType: responseMimeType ?? null,
    },
    "Template sample uploaded as message media",
  );
  return uploadMedia(buffer, mimeType, `template-header.${extension}`, userId);
}

/**
 * Upload a media sample for a message template and return Meta's header handle.
 * Template examples use the resumable upload handle, which is different from
 * the media ID returned by the regular message-media endpoint.
 */
export async function uploadTemplateHeaderMedia(
  fileBuffer: Buffer,
  mimeType: string,
  fileName: string,
  userId: string,
): Promise<string> {
  const credentials = await getCredentials(userId, { allowEnvFallback: false });
  const { accessToken, apiVersion } = credentials;
  const appId = credentials.appId ?? process.env.META_APP_ID?.trim();
  if (!appId) {
    throw new Error("Meta app ID is not configured for template media uploads");
  }

  const uploadParams = new URLSearchParams({
    file_name: fileName,
    file_length: String(fileBuffer.byteLength),
    file_type: mimeType,
  });
  const startResponse = await fetch(
    `${graphBaseForApiVersion(apiVersion)}/${encodeURIComponent(appId)}/uploads?${uploadParams.toString()}`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
    },
  );
  const startData = (await startResponse.json()) as {
    id?: string;
    error?: {
      message?: string;
      code?: number;
      error_subcode?: number;
      fbtrace_id?: string;
    };
  };
  if (!startResponse.ok || !startData.id) {
    const error = startData.error;
    throw new Error(
      `Template media session failed: ${error?.message ?? JSON.stringify(startData)}` +
      (error?.code ? ` (Meta code ${error.code}` : "") +
      (error?.error_subcode ? `, subcode ${error.error_subcode}` : "") +
      (error?.fbtrace_id ? `, trace ${error.fbtrace_id}` : "") +
      (error?.code ? ")" : ""),
    );
  }

  const bytes = new Uint8Array(fileBuffer.byteLength);
  bytes.set(fileBuffer);
  const uploadResponse = await fetch(`${graphBaseForApiVersion(apiVersion)}/${startData.id}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "file_offset": "0",
      "Content-Type": mimeType,
    },
    body: bytes,
  });
  const uploadData = (await uploadResponse.json()) as {
    h?: string;
    error?: {
      message?: string;
      code?: number;
      error_subcode?: number;
      fbtrace_id?: string;
    };
  };
  if (!uploadResponse.ok || !uploadData.h) {
    const error = uploadData.error;
    throw new Error(
      `Template media upload failed: ${error?.message ?? JSON.stringify(uploadData)}` +
      (error?.code ? ` (Meta code ${error.code}` : "") +
      (error?.error_subcode ? `, subcode ${error.error_subcode}` : "") +
      (error?.fbtrace_id ? `, trace ${error.fbtrace_id}` : "") +
      (error?.code ? ")" : ""),
    );
  }
  return uploadData.h;
}

/** Derive the WhatsApp message type from a MIME type. */
export function mediaTypeFromMime(mimeType: string): "image" | "video" | "audio" | "document" {
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType.startsWith("video/")) return "video";
  if (mimeType.startsWith("audio/")) return "audio";
  return "document";
}

/** Send a media message (image / document / video / audio) using an already-uploaded media_id. */
export async function sendMediaMessage(
  to: string,
  mediaId: string,
  type: "image" | "video" | "audio" | "document",
  filename: string | undefined,
  userId: string,
  caption?: string,
) {
  const credentials = await getCredentials(userId, {
    allowEnvFallback: false,
  });
  const { phoneNumberId } = credentials;
  const mediaPayload =
    type === "document"
      ? { id: mediaId, filename: filename ?? "file", ...(caption ? { caption } : {}) }
      : { id: mediaId, ...(caption && (type === "image" || type === "video") ? { caption } : {}) };

  const result = await graphFetchWithUserCredentials<{ messages: Array<{ id: string }> }>(
    `/${phoneNumberId}/messages`,
    credentials,
    {
      method: "POST",
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: normalizeWhatsAppPhone(to),
        type,
        [type]: mediaPayload,
      }),
    },
  );
  return result;
}

/** Send a free-text message within the 24-hour customer-service window. */
export async function sendTextMessage(to: string, body: string, userId: string) {
  const credentials = await getCredentials(userId, {
    allowEnvFallback: false,
  });
  const { phoneNumberId } = credentials;
  const result = await graphFetchWithUserCredentials<{ messages: Array<{ id: string }> }>(
    `/${phoneNumberId}/messages`,
    credentials,
    {
      method: "POST",
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: normalizeWhatsAppPhone(to),
        type: "text",
        text: { body },
      }),
    },
  );
  return result;
}

/** Send an interactive reply-button message (up to 3 buttons). */
export async function sendInteractiveButtons(
  to: string,
  body: string,
  footer: string | undefined,
  buttons: Array<{ id: string; title: string }>,
  userId: string,
) {
  const credentials = await getCredentials(userId, {
    allowEnvFallback: false,
  });
  const { phoneNumberId } = credentials;
  return graphFetchWithUserCredentials<{ messages: Array<{ id: string }> }>(`/${phoneNumberId}/messages`, credentials, {
    method: "POST",
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: normalizeWhatsAppPhone(to),
      type: "interactive",
      interactive: {
        type: "button",
        body: { text: body },
        ...(footer ? { footer: { text: footer } } : {}),
        action: {
          buttons: buttons.slice(0, 3).map((b) => ({
            type: "reply",
            reply: { id: b.id, title: b.title.slice(0, 20) },
          })),
        },
      },
    }),
  });
}

/** Send an interactive list-picker message. */
export async function sendInteractiveList(
  to: string,
  header: string | undefined,
  body: string,
  footer: string | undefined,
  buttonText: string,
  sections: Array<{ title: string; rows: Array<{ id: string; title: string; description?: string }> }>,
  userId: string,
) {
  const credentials = await getCredentials(userId, {
    allowEnvFallback: false,
  });
  const { phoneNumberId } = credentials;
  return graphFetchWithUserCredentials<{ messages: Array<{ id: string }> }>(`/${phoneNumberId}/messages`, credentials, {
    method: "POST",
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: normalizeWhatsAppPhone(to),
      type: "interactive",
      interactive: {
        type: "list",
        ...(header ? { header: { type: "text", text: header } } : {}),
        body: { text: body },
        ...(footer ? { footer: { text: footer } } : {}),
        action: {
          button: buttonText.slice(0, 20),
          sections: sections.map((s) => ({
            title: s.title.slice(0, 24),
            rows: s.rows.map((r) => ({
              id: r.id,
              title: r.title.slice(0, 24),
              ...(r.description ? { description: r.description.slice(0, 72) } : {}),
            })),
          })),
        },
      },
    }),
  });
}

/** Request the user's live location (interactive). */
export async function sendLocationRequest(to: string, body: string, userId: string) {
  const credentials = await getCredentials(userId, {
    allowEnvFallback: false,
  });
  const { phoneNumberId } = credentials;
  return graphFetchWithUserCredentials<{ messages: Array<{ id: string }> }>(`/${phoneNumberId}/messages`, credentials, {
    method: "POST",
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: normalizeWhatsAppPhone(to),
      type: "interactive",
      interactive: {
        type: "location_request_message",
        body: { text: body },
        action: { name: "send_location" },
      },
    }),
  });
}

/** Send a static location pin to the user. */
export async function sendLocationMessage(
  to: string,
  latitude: string,
  longitude: string,
  name: string | undefined,
  userId: string,
) {
  const credentials = await getCredentials(userId, {
    allowEnvFallback: false,
  });
  const { phoneNumberId } = credentials;
  return graphFetchWithUserCredentials<{ messages: Array<{ id: string }> }>(`/${phoneNumberId}/messages`, credentials, {
    method: "POST",
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: normalizeWhatsAppPhone(to),
      type: "location",
      location: { latitude, longitude, ...(name ? { name } : {}) },
    }),
  });
}

/** Send a media message using a public URL (no prior upload needed). */
export async function sendMediaByUrl(
  to: string,
  type: "image" | "video" | "audio" | "document",
  url: string,
  caption: string | undefined,
  filename: string | undefined,
  userId: string,
) {
  const credentials = await getCredentials(userId, {
    allowEnvFallback: false,
  });
  const { phoneNumberId } = credentials;
  const mediaPayload =
    type === "document"
      ? { link: url, ...(caption ? { caption } : {}), ...(filename ? { filename } : {}) }
      : { link: url, ...(caption ? { caption } : {}) };

  return graphFetchWithUserCredentials<{ messages: Array<{ id: string }> }>(`/${phoneNumberId}/messages`, credentials, {
    method: "POST",
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: to.replace(/\s+/g, ""),
      type,
      [type]: mediaPayload,
    }),
  });
}

/** Send a template message to a phone number (E.164 format, e.g. +919876543210). */
export async function sendTemplateMessage(
  to: string,
  templateName: string,
  languageCode: string,
  components: Array<Record<string, unknown>> | undefined,
  userId: string,
) {
  const credentials = await getCredentials(userId, {
    allowEnvFallback: false,
  });
  const { phoneNumberId, accessToken } = credentials;
  const path = `/${phoneNumberId}/messages`;
  const body = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: normalizeWhatsAppPhone(to),
    type: "template",
    template: {
      name: templateName,
      language: { code: languageCode },
      ...(components?.length ? { components } : {}),
    },
  };
  const componentSummary = (components ?? []).map((component) => ({
    type: component.type,
    parameterTypes: Array.isArray(component.parameters)
      ? (component.parameters as Array<Record<string, unknown>>).map((parameter) => ({
          type: parameter.type,
          mediaObject: parameter.type && typeof parameter.type === "string"
            ? (() => {
                const value = parameter[parameter.type] as Record<string, unknown> | undefined;
                return value
                  ? { hasId: typeof value.id === "string", hasLink: typeof value.link === "string" }
                  : null;
              })()
            : null,
        }))
      : [],
  }));
  logger.info(
    { userId, templateName, recipientLast4: maskWhatsAppRecipient(to), componentSummary },
    "Sending WhatsApp template message",
  );
  let result: { messages: Array<{ id: string }> };
  try {
    result = await graphFetchWithUserCredentials<{ messages: Array<{ id: string }> }>(
      path,
      credentials,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    );
  } catch (err) {
    const response = err instanceof MetaApiError && err.response && typeof err.response === "object"
      ? (err.response as { error?: {
          code?: number;
          error_subcode?: number;
          type?: string;
          fbtrace_id?: string;
          message?: string;
          error_data?: { details?: string };
        } })
      : {};
    const metaError = response.error;
    logger.error(
      {
        userId,
        phoneNumberId,
        templateName,
        recipientLast4: maskWhatsAppRecipient(to),
        ...(err instanceof MetaApiError ? { httpStatus: err.status } : {}),
        ...(typeof metaError?.code === "number" ? { metaErrorCode: metaError.code } : {}),
        ...(typeof metaError?.error_subcode === "number" ? { metaErrorSubcode: metaError.error_subcode } : {}),
        ...(metaError?.type ? { metaErrorType: metaError.type } : {}),
        ...(metaError?.message ? { metaErrorTitle: sanitizeMetaDiagnostic(metaError.message) } : {}),
        ...(metaError?.error_data?.details ? { metaErrorDetails: sanitizeMetaDiagnostic(metaError.error_data.details) } : {}),
        ...(metaError?.fbtrace_id ? { fbtraceId: metaError.fbtrace_id } : {}),
      },
      "WhatsApp template send request rejected",
    );
    throw err;
  }
  logger.info(
    {
      userId,
      templateName,
      messageId: result.messages?.[0]?.id ?? null,
      messageCount: result.messages?.length ?? 0,
    },
    "WhatsApp template accepted by Meta",
  );
  return { ...result, _metaRequest: { method: "POST", path, body } };
}

function sanitizeFlowScreenId(id: string): string {
  const digitWords = ["ZERO", "ONE", "TWO", "THREE", "FOUR", "FIVE", "SIX", "SEVEN", "EIGHT", "NINE"];
  return id.replace(/\d/g, (digit) => digitWords[Number(digit)] ?? digit);
}

export type CampaignFlow = {
  _id: unknown;
  name: string;
  metaFlowId?: string | null;
  screens?: Array<{ id: string }>;
};

/**
 * Send a WhatsApp Flow through the same strict tenant credential path used by
 * campaign template sends. The token carries campaign context so inbound
 * submissions can be attributed back to the originating campaign.
 */
export async function sendWhatsAppFlowMessage(
  to: string,
  flow: CampaignFlow,
  userId: string,
  context: { campaignId: string; recipientId: string },
) {
  if (!flow.metaFlowId) throw new Error("Flow has not been published to Meta");

  const credentials = await getCredentials(userId, {
    allowEnvFallback: false,
  });
  const { phoneNumberId } = credentials;
  const flowToken = [
    "flow",
    String(flow._id),
    "campaign",
    context.campaignId,
    "recipient",
    context.recipientId,
    Date.now(),
  ].join("_");
  const firstScreenId = sanitizeFlowScreenId(flow.screens?.[0]?.id ?? "SCREEN_A");
  const path = `/${phoneNumberId}/messages`;
  const body = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: normalizeWhatsAppPhone(to),
    type: "interactive",
    interactive: {
      type: "flow",
      header: { type: "text", text: flow.name },
      body: { text: "Please complete the form below." },
      footer: { text: "Powered by Airavata" },
      action: {
        name: "flow",
        parameters: {
          flow_message_version: "3",
          flow_token: flowToken,
          flow_id: flow.metaFlowId,
          flow_cta: "Open Form",
          flow_action: "navigate",
          flow_action_payload: { screen: firstScreenId },
        },
      },
    },
  };

  const result = await graphFetchWithUserCredentials<{ messages: Array<{ id: string }> }>(
    path,
    credentials,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );

  if (!result.messages?.[0]?.id) {
    throw new Error("Meta accepted the Flow request but did not return a message ID");
  }
  return { ...result, flowToken, _metaRequest: { method: "POST", path, body } };
}

type WaPayOrderStatus = "pending" | "captured" | "failed";

function assertPaymentPhoneNumber(
  actualPhoneNumberId: string,
  expectedPhoneNumberId: string,
): void {
  if (actualPhoneNumberId !== expectedPhoneNumberId) {
    throw new Error(
      "The currently connected WhatsApp number does not match the number used for this payment order",
    );
  }
}

export async function sendWhatsAppOrderDetails(input: {
  userId: string;
  expectedPhoneNumberId: string;
  recipientPhone: string;
  referenceId: string;
  configurationName: string;
  messageBody: string;
  messageFooter?: string;
  orderInput: WaPayCreateOrderInput;
  amounts: WaPayOrderAmounts;
}): Promise<{ messageId: string }> {
  const credentials = await getCredentials(input.userId, {
    allowEnvFallback: false,
  });
  const { phoneNumberId } = credentials;
  assertPaymentPhoneNumber(phoneNumberId, input.expectedPhoneNumberId);

  const path = `/${encodeURIComponent(phoneNumberId)}/messages`;
  const body = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: normalizeWhatsAppPhone(input.recipientPhone),
    type: "interactive",
    interactive: {
      type: "order_details",
      body: { text: input.messageBody },
      ...(input.messageFooter ? { footer: { text: input.messageFooter } } : {}),
      action: {
        name: "review_and_pay",
        parameters: buildOrderDetailsParameters(
          input.orderInput,
          input.amounts,
          input.referenceId,
          input.configurationName,
        ),
      },
    },
  };
  const result = await graphFetchWithUserCredentials<{ messages?: Array<{ id?: string }> }>(
    path,
    credentials,
    { method: "POST", body: JSON.stringify(body) },
  );
  const messageId = result.messages?.[0]?.id;
  if (!messageId) {
    throw new Error("Meta accepted the payment request but did not return a message ID");
  }
  return { messageId };
}

export async function lookupWhatsAppPayment(
  userId: string,
  expectedPhoneNumberId: string,
  configurationName: string,
  referenceId: string,
): Promise<Record<string, unknown>> {
  const credentials = await getCredentials(userId, {
    allowEnvFallback: false,
  });
  const { phoneNumberId } = credentials;
  assertPaymentPhoneNumber(phoneNumberId, expectedPhoneNumberId);
  const path =
    `/${encodeURIComponent(phoneNumberId)}/payments/` +
    `${encodeURIComponent(configurationName)}/${encodeURIComponent(referenceId)}`;
  return graphFetchWithUserCredentials<Record<string, unknown>>(path, credentials);
}

export async function refundWhatsAppPayment(input: {
  userId: string;
  expectedPhoneNumberId: string;
  paymentConfigId: string;
  referenceId: string;
  amountValue: number;
  speed: "instant" | "normal";
}): Promise<Record<string, unknown>> {
  const credentials = await getCredentials(input.userId, {
    allowEnvFallback: false,
  });
  const { phoneNumberId } = credentials;
  assertPaymentPhoneNumber(phoneNumberId, input.expectedPhoneNumberId);
  const path = `/${encodeURIComponent(phoneNumberId)}/payments_refund`;
  const body = {
    messaging_product: "whatsapp",
    payment_config_id: input.paymentConfigId,
    reference_id: input.referenceId,
    amount: {
      currency: "INR",
      value: String(input.amountValue),
      offset: String(INR_OFFSET),
    },
    speed: input.speed,
  };
  return graphFetchWithUserCredentials<Record<string, unknown>>(path, credentials, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function sendWhatsAppOrderStatus(input: {
  userId: string;
  expectedPhoneNumberId: string;
  recipientPhone: string;
  referenceId: string;
  status: WaPayOrderStatus;
  description?: string;
}): Promise<{ messageId: string }> {
  const credentials = await getCredentials(input.userId, {
    allowEnvFallback: false,
  });
  const { phoneNumberId } = credentials;
  assertPaymentPhoneNumber(phoneNumberId, input.expectedPhoneNumberId);

  const path = `/${encodeURIComponent(phoneNumberId)}/messages`;
  const body = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: normalizeWhatsAppPhone(input.recipientPhone),
    type: "interactive",
    interactive: {
      type: "order_status",
      body: { text: input.description ?? "Payment status updated." },
      action: {
        name: "review_order",
        parameters: {
          reference_id: input.referenceId,
          order: {
            status: input.status,
            ...(input.description ? { description: input.description } : {}),
          },
        },
      },
    },
  };
  const result = await graphFetchWithUserCredentials<{ messages?: Array<{ id?: string }> }>(
    path,
    credentials,
    { method: "POST", body: JSON.stringify(body) },
  );
  const messageId = result.messages?.[0]?.id;
  if (!messageId) {
    throw new Error("Meta accepted the order-status update but did not return a message ID");
  }
  return { messageId };
}
