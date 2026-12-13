/**
 * GET /api/phonenumbers
 * Fetches the phone number details registered to this WABA from Meta's Graph API.
 * Meta deprecated messaging_limit_tier; use the Business Manager messaging
 * limit field for the current limit shown in WhatsApp Manager.
 */
import { Router, type Response } from "express";
import { authenticate, type AuthRequest } from "../middlewares/authenticate";
import { safeMetaPhoneNumberDisplay } from "../lib/metaPhoneNumberDisplay";
import { getCredentials, logMetaTokenAuthFailure } from "../lib/whatsapp";

const router = Router();

const GRAPH_BASE = "https://graph.facebook.com/v20.0";
const PHONE_NUMBER_FIELDS = [
  "id",
  "display_phone_number",
  "verified_name",
  "quality_rating",
  "whatsapp_business_manager_messaging_limit",
  "status",
].join(",");

type MetaPhoneNumber = {
  id?: string;
  display_phone_number?: string;
  verified_name?: string;
  quality_rating?: string;
  whatsapp_business_manager_messaging_limit?: string | number;
  status?: string;
};

type MetaPhoneNumbersResponse = {
  data?: MetaPhoneNumber[];
  error?: {
    message?: string;
    type?: string;
    code?: number;
    error_subcode?: number;
    fbtrace_id?: string;
  };
};

function shapePhoneNumber(phone: MetaPhoneNumber, fallbackId?: string, wabaId?: string) {
  return {
    id: phone.id ?? fallbackId ?? "",
    number: safeMetaPhoneNumberDisplay(
      phone.display_phone_number,
      phone.id,
      fallbackId,
      wabaId,
    ),
    verifiedName: phone.verified_name ?? "—",
    quality: phone.quality_rating ?? "—",
    // The legacy messaging_limit_tier can lag behind WhatsApp Manager.
    // Do not present it as the current limit when Meta omits the current field.
    messagingTier: phone.whatsapp_business_manager_messaging_limit == null
      ? "—"
      : String(phone.whatsapp_business_manager_messaging_limit),
    status: phone.status ?? "UNKNOWN",
    verified: true,
  };
}

async function sendMetaPhoneError(
  req: AuthRequest,
  res: Response,
  metaResponse: globalThis.Response,
  data: MetaPhoneNumbersResponse,
  accessToken: string,
  wabaId?: string,
  phoneNumberId?: string,
): Promise<boolean> {
  if (!data.error && metaResponse.ok) return false;
  if (data.error?.code === 190) {
    void logMetaTokenAuthFailure({
      accessToken,
      tenantUserId: req.user!.userId,
      ...(wabaId ? { wabaId } : {}),
      apiPath: encodeURIComponent(phoneNumberId ?? wabaId ?? ""),
      method: "GET",
      error: {
        httpStatus: metaResponse.status,
        code: data.error.code,
        subcode: data.error.error_subcode,
        type: data.error.type,
        fbtraceId: data.error.fbtrace_id,
        message: data.error.message,
      },
    });
  }
  res.status(502).json({
    error: data.error?.message ?? "Meta phone-number details are temporarily unavailable",
  });
  return true;
}

export async function getPhoneNumbers(req: AuthRequest, res: Response): Promise<void> {
  try {
    const { wabaId, accessToken } = await getCredentials(req.user!.userId, {
      allowEnvFallback: false,
    });
    if (!wabaId) {
      res.status(409).json({ error: "WhatsApp is not connected for this account" });
      return;
    }

    const resp = await fetch(
      `${GRAPH_BASE}/${encodeURIComponent(wabaId)}/phone_numbers?fields=${encodeURIComponent(PHONE_NUMBER_FIELDS)}`,
      { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(8_000) }
    );
    const data = (await resp.json()) as MetaPhoneNumbersResponse;
    if (await sendMetaPhoneError(req, res, resp, data, accessToken, wabaId)) return;

    const numbers = (data.data ?? []).map((phone) => shapePhoneNumber(phone, undefined, wabaId));

    res.json({ numbers });
  } catch (err: unknown) {
    if (err instanceof Error && err.message === "WhatsApp is not connected for this account") {
      res.status(409).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
}

export async function getCurrentPhoneNumber(req: AuthRequest, res: Response): Promise<void> {
  try {
    const { wabaId, phoneNumberId, accessToken } = await getCredentials(req.user!.userId, {
      allowEnvFallback: false,
    });
    if (!phoneNumberId) {
      res.status(409).json({ error: "WhatsApp is not connected for this account" });
      return;
    }

    const path = encodeURIComponent(phoneNumberId);
    const resp = await fetch(
      `${GRAPH_BASE}/${path}?fields=${encodeURIComponent(PHONE_NUMBER_FIELDS)}`,
      { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(8_000) },
    );
    const data = (await resp.json()) as MetaPhoneNumbersResponse & MetaPhoneNumber;
    if (await sendMetaPhoneError(req, res, resp, data, accessToken, wabaId, phoneNumberId)) return;

    res.json({ numbers: [shapePhoneNumber(data, phoneNumberId, wabaId)] });
  } catch (err: unknown) {
    if (err instanceof Error && err.message === "WhatsApp is not connected for this account") {
      res.status(409).json({ error: err.message });
      return;
    }
    res.status(500).json({ error: err instanceof Error ? err.message : "Unknown error" });
  }
}

router.get("/phonenumbers", authenticate, getPhoneNumbers);

export default router;
