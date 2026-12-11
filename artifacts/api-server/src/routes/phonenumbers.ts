/**
 * GET /api/phonenumbers
 * Fetches the phone number details registered to this WABA from Meta's Graph API.
 * Meta deprecated messaging_limit_tier; use the Business Manager messaging
 * limit field for the current limit shown in WhatsApp Manager.
 */
import { Router, type Response } from "express";
import { authenticate, type AuthRequest } from "../middlewares/authenticate";
import { getCredentials, logMetaTokenAuthFailure } from "../lib/whatsapp";

const router = Router();

const GRAPH_BASE = "https://graph.facebook.com/v20.0";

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
      `${GRAPH_BASE}/${wabaId}/phone_numbers?fields=display_phone_number,verified_name,quality_rating,messaging_limit_tier,whatsapp_business_manager_messaging_limit,status`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    const data = (await resp.json()) as {
      data?: Array<{
        id: string;
        display_phone_number: string;
        verified_name: string;
        quality_rating: string;
        messaging_limit_tier?: string;
        whatsapp_business_manager_messaging_limit?: string | number;
        status: string;
      }>;
      error?: {
        message?: string;
        type?: string;
        code?: number;
        error_subcode?: number;
        fbtrace_id?: string;
      };
    };

    if (data.error) {
      if (data.error.code === 190) {
        void logMetaTokenAuthFailure({
          accessToken,
          tenantUserId: req.user!.userId,
          wabaId,
          apiPath: `${encodeURIComponent(wabaId)}/phone_numbers`,
          method: "GET",
          error: {
            httpStatus: resp.status,
            code: data.error.code,
            subcode: data.error.error_subcode,
            type: data.error.type,
            fbtraceId: data.error.fbtrace_id,
            message: data.error.message,
          },
        });
      }
      res.status(502).json({ error: data.error.message });
      return;
    }

    const numbers = (data.data ?? []).map((pn) => ({
      id: pn.id,
      number: pn.display_phone_number,
      verifiedName: pn.verified_name,
      quality: pn.quality_rating ?? "UNKNOWN",
      messagingTier: String(
        pn.whatsapp_business_manager_messaging_limit ??
        pn.messaging_limit_tier ??
        "—",
      ),
      status: pn.status ?? "CONNECTED",
      verified: true,
    }));

    res.json({ numbers });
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
