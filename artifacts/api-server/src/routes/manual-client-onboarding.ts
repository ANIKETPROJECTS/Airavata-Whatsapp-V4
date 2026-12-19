import { randomBytes } from "node:crypto";
import { Router, type RequestHandler } from "express";
import mongoose from "mongoose";
import { WhatsAppCredentialModel } from "../models/WhatsAppCredential";
import { UserModel } from "../models/User";
import { decryptToken, encryptToken } from "../lib/credentialCrypto";
import { logger } from "../lib/logger";
import { runWithTenant } from "../lib/tenantDatabase";
import { isProtectedMasterAdminUser } from "../lib/protectedMasterAdmin";
import type { AuthRequest } from "../middlewares/authenticate";

const router = Router({ mergeParams: true });
const DEFAULT_API_VERSION = "v25.0";
const GRAPH_HOST = "https://graph.facebook.com";
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 10;
const rateLimitBuckets = new Map<string, { startedAt: number; count: number }>();

type ManualConnectionInput = {
  wabaId: string;
  phoneNumberId: string;
  accessToken: string;
  appId: string;
  appSecret: string;
  webhookVerifyToken?: string;
};

type MetaPhoneInfo = {
  id?: string;
  display_phone_number?: string;
  verified_name?: string;
  quality_rating?: string;
  code_verification_status?: string;
  platform_type?: string;
  status?: string;
  name_status?: string;
};

type MetaErrorBody = {
  error?: {
    message?: string;
    code?: number;
    error_subcode?: number;
    fbtrace_id?: string;
  };
};

type MetaDebugTokenResponse = {
  data?: {
    is_valid?: boolean;
    app_id?: string;
  };
  error?: MetaErrorBody["error"];
};

class MetaConnectionError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly metaCode?: number,
    readonly fbtraceId?: string,
  ) {
    super(message);
    this.name = "MetaConnectionError";
  }
}

function getUserId(req: Parameters<RequestHandler>[0]): mongoose.Types.ObjectId | null {
  const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  return mongoose.Types.ObjectId.isValid(rawId)
    ? new mongoose.Types.ObjectId(rawId)
    : null;
}

function graphBase(apiVersion: string): string {
  if (!/^v\d+\.\d+$/.test(apiVersion)) {
    throw new Error("Stored Meta API version is invalid");
  }
  return `${GRAPH_HOST}/${apiVersion}`;
}

function safeBaseUrl(): string | null {
  const value = process.env.BASE_URL?.trim();
  if (!value) return null;
  try {
    const parsed = new URL(value);
    const isLocalHttp =
      parsed.protocol === "http:" &&
      ["localhost", "127.0.0.1"].includes(parsed.hostname);
    if (
      (parsed.protocol !== "https:" && !isLocalHttp) ||
      parsed.username ||
      parsed.password
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

const rateLimitAdminMetaActions: RequestHandler = (req, res, next) => {
  const now = Date.now();
  const staleBefore = now - RATE_LIMIT_WINDOW_MS;
  for (const [key, bucket] of rateLimitBuckets) {
    if (bucket.startedAt <= staleBefore) rateLimitBuckets.delete(key);
  }

  const adminId = (req as AuthRequest).user?.userId ?? "master-admin";
  const key = `${req.ip ?? "unknown"}:${adminId}`;
  const bucket = rateLimitBuckets.get(key);
  if (!bucket || bucket.startedAt <= staleBefore) {
    rateLimitBuckets.set(key, { startedAt: now, count: 1 });
    next();
    return;
  }
  if (bucket.count >= RATE_LIMIT_MAX) {
    res.setHeader("Retry-After", String(Math.ceil((bucket.startedAt + RATE_LIMIT_WINDOW_MS - now) / 1000)));
    res.status(429).json({ error: "Too many Meta connection requests. Wait a minute and try again." });
    return;
  }
  bucket.count += 1;
  next();
};

router.use(rateLimitAdminMetaActions);

function readManualInput(body: unknown): ManualConnectionInput | null {
  if (!body || typeof body !== "object") return null;
  const input = body as Record<string, unknown>;
  const wabaId = typeof input.wabaId === "string" ? input.wabaId.trim() : "";
  const phoneNumberId = typeof input.phoneNumberId === "string" ? input.phoneNumberId.trim() : "";
  const accessToken = typeof input.accessToken === "string" ? input.accessToken.trim() : "";
  const appId = typeof input.appId === "string" ? input.appId.trim() : "";
  const appSecret = typeof input.appSecret === "string" ? input.appSecret.trim() : "";
  const webhookVerifyToken =
    typeof input.webhookVerifyToken === "string" ? input.webhookVerifyToken.trim() : "";
  if (
    !/^\d{5,30}$/.test(wabaId) ||
    !/^\d{5,30}$/.test(phoneNumberId) ||
    accessToken.length < 30 ||
    accessToken.length > 4096 ||
    /\s/.test(accessToken) ||
    !/^\d{5,30}$/.test(appId) ||
    appSecret.length < 16 ||
    appSecret.length > 256 ||
    (webhookVerifyToken && (
      webhookVerifyToken.length < 16 ||
      webhookVerifyToken.length > 256 ||
      /\s/.test(webhookVerifyToken)
    ))
  ) {
    return null;
  }
  return {
    wabaId,
    phoneNumberId,
    accessToken,
    appId,
    appSecret,
    ...(webhookVerifyToken ? { webhookVerifyToken } : {}),
  };
}

async function callMeta<T>(
  apiVersion: string,
  path: string,
  accessToken: string,
  init: RequestInit = {},
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${graphBase(apiVersion)}/${path.replace(/^\/+/, "")}`, {
      ...init,
      signal: AbortSignal.timeout(15_000),
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
    });
  } catch {
    throw new MetaConnectionError("Could not reach Meta. Check the connection and try again.", 502);
  }

  const raw = await response.text();
  let data: (T & MetaErrorBody) | MetaErrorBody = {};
  try {
    data = JSON.parse(raw) as typeof data;
  } catch {
    if (!response.ok) {
      throw new MetaConnectionError("Meta returned an unreadable response.", 502);
    }
  }
  const metaError = (data as MetaErrorBody).error;
  if (!response.ok || metaError) {
    const message = metaError?.message
      ?.replaceAll(accessToken, "[credential redacted]")
      .slice(0, 300) || "Meta rejected the request.";
    throw new MetaConnectionError(
      message,
      response.status >= 400 && response.status < 500 ? 400 : 502,
      metaError?.code,
      metaError?.fbtrace_id,
    );
  }
  return data as T;
}

async function verifyAccessTokenMatchesApp(input: ManualConnectionInput): Promise<void> {
  const params = new URLSearchParams({
    input_token: input.accessToken,
    access_token: `${input.appId}|${input.appSecret}`,
  });
  let response: Response;
  try {
    response = await fetch(
      `${graphBase(DEFAULT_API_VERSION)}/debug_token?${params.toString()}`,
      { signal: AbortSignal.timeout(15_000) },
    );
  } catch {
    throw new MetaConnectionError("Could not validate the client Meta app credentials.", 502);
  }

  let result: MetaDebugTokenResponse = {};
  try {
    result = await response.json() as MetaDebugTokenResponse;
  } catch {
    throw new MetaConnectionError("Meta returned an unreadable app-credential response.", 502);
  }

  if (!response.ok || result.error) {
    const message = result.error?.message
      ?.replaceAll(input.accessToken, "[credential redacted]")
      .replaceAll(input.appSecret, "[credential redacted]")
      .slice(0, 300);
    throw new MetaConnectionError(
      message || "Meta could not validate the client app and access token.",
      response.status >= 400 && response.status < 500 ? 400 : 502,
      result.error?.code,
      result.error?.fbtrace_id,
    );
  }
  if (result.data?.is_valid !== true || result.data.app_id !== input.appId) {
    throw new MetaConnectionError(
      "The system user access token is not valid for this Meta app.",
      400,
    );
  }
}

async function verifyPhoneBelongsToWaba(
  wabaId: string,
  phoneNumberId: string,
  accessToken: string,
  apiVersion: string,
): Promise<MetaPhoneInfo> {
  const phone = await callMeta<MetaPhoneInfo>(
    apiVersion,
    `${encodeURIComponent(phoneNumberId)}?fields=id,display_phone_number,verified_name,quality_rating,code_verification_status,platform_type,status,name_status`,
    accessToken,
  );
  if (phone.id !== phoneNumberId) {
    throw new MetaConnectionError("Meta returned a different phone number ID.", 400);
  }

  let nextUrl: string | undefined =
    `${graphBase(apiVersion)}/${encodeURIComponent(wabaId)}/phone_numbers?fields=id&limit=100`;
  let found = false;
  for (let page = 0; nextUrl && page < 10; page += 1) {
    const parsedUrl = new URL(nextUrl);
    if (parsedUrl.protocol !== "https:" || parsedUrl.hostname !== "graph.facebook.com") {
      throw new MetaConnectionError("Meta returned an invalid phone-list link.", 502);
    }
    let response: Response;
    try {
      response = await fetch(parsedUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new MetaConnectionError("Could not reach Meta. Check the connection and try again.", 502);
    }
    const raw = await response.text();
    let pageData: {
      data?: Array<{ id?: string }>;
      paging?: { next?: string; cursors?: { after?: string } };
      error?: MetaErrorBody["error"];
    } = {};
    try {
      pageData = JSON.parse(raw) as typeof pageData;
    } catch {
      throw new MetaConnectionError("Meta returned an unreadable phone-list response.", 502);
    }
    if (!response.ok || pageData.error) {
      throw new MetaConnectionError(
        pageData.error?.message
          ?.replaceAll(accessToken, "[credential redacted]")
          .slice(0, 300) || "Meta could not list this WABA's phone numbers.",
        response.status >= 400 && response.status < 500 ? 400 : 502,
        pageData.error?.code,
        pageData.error?.fbtrace_id,
      );
    }
    found ||= (pageData.data ?? []).some((item) => item.id === phoneNumberId);
    const after =
      pageData.paging?.cursors?.after ??
      (pageData.paging?.next
        ? new URL(pageData.paging.next).searchParams.get("after") ?? undefined
        : undefined);
    nextUrl = after
      ? `${graphBase(apiVersion)}/${encodeURIComponent(wabaId)}/phone_numbers?fields=id&limit=100&after=${encodeURIComponent(after)}`
      : undefined;
    if (found) break;
  }
  if (!found) {
    throw new MetaConnectionError("This phone number is not registered in the selected WABA.", 400);
  }
  return phone;
}

function publicPhoneInfo(phone: MetaPhoneInfo) {
  return {
    displayPhone: phone.display_phone_number ?? null,
    status: phone.status ?? phone.code_verification_status ?? "available",
    nameStatus: phone.name_status ?? null,
    platformType: phone.platform_type ?? null,
    qualityRating: phone.quality_rating ?? null,
  };
}

async function getManualCredential(userId: string) {
  return runWithTenant(userId, () =>
    WhatsAppCredentialModel.findOne({ userId })
      .select("+accessTokenEncrypted")
      .lean(),
  );
}

function respondWithError(
  res: Parameters<RequestHandler>[1],
  error: unknown,
  userId: string,
  operation: string,
) {
  if (error instanceof MetaConnectionError) {
    logger.warn(
      { userId, operation, statusCode: error.statusCode, metaCode: error.metaCode, fbtraceId: error.fbtraceId },
      "Manual Meta connection request failed",
    );
    res.status(error.statusCode).json({
      error: error.message,
      ...(error.metaCode ? { meta: { code: error.metaCode, fbtraceId: error.fbtraceId } } : {}),
    });
    return;
  }
  logger.error(
    { userId, operation, errorName: error instanceof Error ? error.name : "unknown" },
    "Manual Meta connection request failed",
  );
  res.status(500).json({ error: "The manual WhatsApp connection could not be completed." });
}

router.post("/test", async (req, res) => {
  const userId = getUserId(req);
  if (!userId) {
    res.status(400).json({ error: "Invalid client ID." });
    return;
  }
  const input = readManualInput(req.body);
  if (!input) {
    res.status(400).json({ error: "Enter valid WABA, phone number, app IDs, and credentials." });
    return;
  }
  try {
    await verifyAccessTokenMatchesApp(input);
    const phone = await verifyPhoneBelongsToWaba(
      input.wabaId,
      input.phoneNumberId,
      input.accessToken,
      DEFAULT_API_VERSION,
    );
    res.json({ valid: true, ...publicPhoneInfo(phone) });
  } catch (error) {
    respondWithError(res, error, String(userId), "test");
  }
});

router.post("/", async (req, res) => {
  const userId = getUserId(req);
  if (!userId) {
    res.status(400).json({ error: "Invalid client ID." });
    return;
  }
  const input = readManualInput(req.body);
  if (!input) {
    res.status(400).json({ error: "Enter valid WABA, phone number, app IDs, and credentials." });
    return;
  }
  const baseUrl = safeBaseUrl();
  if (!baseUrl) {
    res.status(503).json({ error: "Set a valid HTTPS BASE_URL before creating client webhooks." });
    return;
  }

  try {
    const user = await UserModel.findById(userId)
      .select("_id businessName email isProtectedMasterAdmin metaWabaConnected metaWabaId metaPhoneNumberId")
      .lean();
    if (!user) {
      res.status(404).json({ error: "Client account not found." });
      return;
    }
    if (isProtectedMasterAdminUser(user)) {
      res.status(409).json({ error: "The protected operator account must keep using its deployment credentials." });
      return;
    }

    const existing = await getManualCredential(String(userId));
    if (existing || user.metaWabaConnected) {
      res.status(409).json({
        error: existing?.onboardingType === "manual"
          ? "This client already has a manual connection. Use token rotation to replace its access token."
          : "This client already has a WhatsApp connection. Disconnect it first if you intend to replace it.",
      });
      return;
    }
    const conflictingUser = await UserModel.findOne({
      _id: { $ne: userId },
      $or: [{ metaWabaId: input.wabaId }, { metaPhoneNumberId: input.phoneNumberId }],
    }).select("_id").lean();
    if (conflictingUser) {
      res.status(409).json({ error: "That WABA or phone number is already assigned to another client." });
      return;
    }

    await verifyAccessTokenMatchesApp(input);
    const phone = await verifyPhoneBelongsToWaba(
      input.wabaId,
      input.phoneNumberId,
      input.accessToken,
      DEFAULT_API_VERSION,
    );
    await callMeta<{ success?: boolean }>(
      DEFAULT_API_VERSION,
      `${encodeURIComponent(input.wabaId)}/subscribed_apps`,
      input.accessToken,
      { method: "POST", body: JSON.stringify({}) },
    );

    const webhookVerifyToken = input.webhookVerifyToken ?? randomBytes(32).toString("base64url");
    const webhookUrl = new URL(`/api/webhook/${userId}`, baseUrl).toString();
    await runWithTenant(String(userId), () =>
      WhatsAppCredentialModel.create({
        userId,
        wabaId: input.wabaId,
        phoneNumberId: input.phoneNumberId,
        displayPhone: phone.display_phone_number,
        accessTokenEncrypted: encryptToken(input.accessToken),
        onboardingType: "manual",
        appId: input.appId,
        appSecretEncrypted: encryptToken(input.appSecret),
        webhookVerifyTokenEncrypted: encryptToken(webhookVerifyToken),
        apiVersion: DEFAULT_API_VERSION,
        status: "active",
      }),
    );

    try {
      await UserModel.updateOne(
        { _id: userId },
        {
          $set: {
            metaWabaConnected: true,
            metaWabaId: input.wabaId,
            metaPhoneNumberId: input.phoneNumberId,
            waStatus: phone.status ?? phone.code_verification_status ?? "available",
            waQuality: phone.quality_rating,
            waPlatformType: phone.platform_type,
            waNameStatus: phone.name_status,
            "waOnboarding.state": "connected",
          },
          $unset: { metaWabaAccessToken: 1, metaEmbeddedSignupCode: 1 },
        },
      );
    } catch {
      await runWithTenant(String(userId), () => WhatsAppCredentialModel.deleteOne({ userId }));
      throw new Error("The client connection could not be saved.");
    }

    res.status(201).json({
      clientId: String(userId),
      webhookUrl,
      webhookVerifyToken,
      ...publicPhoneInfo(phone),
    });
  } catch (error) {
    respondWithError(res, error, String(userId), "connect");
  }
});

router.post("/rotate-token", async (req, res) => {
  const userId = getUserId(req);
  const accessToken =
    req.body && typeof req.body.accessToken === "string" ? req.body.accessToken.trim() : "";
  if (!userId) {
    res.status(400).json({ error: "Invalid client ID." });
    return;
  }
  if (accessToken.length < 30 || accessToken.length > 4096 || /\s/.test(accessToken)) {
    res.status(400).json({ error: "Enter a valid access token." });
    return;
  }
  try {
    const existing = await getManualCredential(String(userId));
    if (!existing || existing.onboardingType !== "manual") {
      res.status(404).json({ error: "Manual WhatsApp credentials were not found for this client." });
      return;
    }
    const phone = await verifyPhoneBelongsToWaba(
      existing.wabaId,
      existing.phoneNumberId,
      accessToken,
      existing.apiVersion ?? DEFAULT_API_VERSION,
    );
    await callMeta(
      existing.apiVersion ?? DEFAULT_API_VERSION,
      `${encodeURIComponent(existing.wabaId)}/subscribed_apps`,
      accessToken,
      { method: "POST", body: JSON.stringify({}) },
    );
    await runWithTenant(String(userId), () =>
      WhatsAppCredentialModel.updateOne(
        { userId },
        { $set: { accessTokenEncrypted: encryptToken(accessToken), displayPhone: phone.display_phone_number, status: "active" } },
      ),
    );
    res.json({ ok: true });
  } catch (error) {
    respondWithError(res, error, String(userId), "rotate-token");
  }
});

router.post("/register-number", async (req, res) => {
  const userId = getUserId(req);
  const pin = req.body && typeof req.body.pin === "string" ? req.body.pin.trim() : "";
  if (!userId) {
    res.status(400).json({ error: "Invalid client ID." });
    return;
  }
  if (!/^\d{6}$/.test(pin)) {
    res.status(400).json({ error: "The WhatsApp registration PIN must contain six digits." });
    return;
  }
  try {
    const existing = await getManualCredential(String(userId));
    if (!existing || existing.onboardingType !== "manual") {
      res.status(404).json({ error: "Manual WhatsApp credentials were not found for this client." });
      return;
    }
    await callMeta(
      existing.apiVersion ?? DEFAULT_API_VERSION,
      `${encodeURIComponent(existing.phoneNumberId)}/register`,
      decryptToken(existing.accessTokenEncrypted),
      { method: "POST", body: JSON.stringify({ messaging_product: "whatsapp", pin }) },
    );
    res.json({ ok: true });
  } catch (error) {
    respondWithError(res, error, String(userId), "register-number");
  }
});

router.get("/health", async (req, res) => {
  const userId = getUserId(req);
  if (!userId) {
    res.status(400).json({ error: "Invalid client ID." });
    return;
  }
  try {
    const existing = await getManualCredential(String(userId));
    if (!existing || existing.onboardingType !== "manual") {
      res.status(404).json({ error: "Manual WhatsApp credentials were not found for this client." });
      return;
    }
    const phone = await callMeta<MetaPhoneInfo>(
      existing.apiVersion ?? DEFAULT_API_VERSION,
      `${encodeURIComponent(existing.phoneNumberId)}?fields=id,display_phone_number,verified_name,quality_rating,code_verification_status,platform_type,status,name_status`,
      decryptToken(existing.accessTokenEncrypted),
    );
    const health = publicPhoneInfo(phone);
    await UserModel.updateOne(
      { _id: userId },
      {
        $set: {
          waStatus: health.status,
          waQuality: health.qualityRating,
          waPlatformType: health.platformType,
          waNameStatus: health.nameStatus,
        },
      },
    );
    res.json(health);
  } catch (error) {
    respondWithError(res, error, String(userId), "health");
  }
});

export default router;
