import { Router, type Response } from "express";
import mongoose from "mongoose";
import { authenticate, type AuthRequest } from "../middlewares/authenticate";
import { cachedValue } from "../lib/performanceCache";
import { UserModel } from "../models/User";
import { ContactModel } from "../models/Contact";
import { CampaignModel } from "../models/Campaign";
import { TemplateModel } from "../models/Template";
import { ChatbotFlowModel } from "../models/ChatbotFlow";
import { CreditTransactionModel } from "../models/CreditTransaction";
import { messageStatsSummary, statsForCampaign } from "./campaigns";
import { fastConversations } from "../lib/fastConversations";
import { legacyConversations } from "./conversations";
import { facebookConnectionStatus, facebookRecoveryStatus } from "./integration";
import { getCurrentPhoneNumber } from "./phonenumbers";

const router = Router();
async function capture(handler: (req: AuthRequest, res: Response) => Promise<unknown>, req: AuthRequest) {
  let body: any;
  let code = 200;
  await handler(req, {
    status(value: number) { code = value; return this; },
    json(value: unknown) { body = value; return this; },
  } as unknown as Response);
  if (code >= 400) throw new Error(body?.error ?? "Dashboard data unavailable");
  return body;
}

router.get("/dashboard/summary", authenticate, async (req: AuthRequest, res) => {
  try {
    const summary = await cachedValue(`dashboard:${req.user!.userId}`, 60_000, async () => {
      const userId = new mongoose.Types.ObjectId(req.user!.userId);
      const [user, statsData, campaigns, templates, flows, contactsTotal, transactions, conversations] = await Promise.all([
        UserModel.findById(userId).select("creditBalance billingMode metaWabaConnected metaPhoneNumberId phone waOnboarding waStatus waQuality waTier").lean(),
        capture(messageStatsSummary, req),
        CampaignModel.find({ userId }).populate("templateId", "name").sort({ createdAt: -1 }).lean(),
        TemplateModel.find({ userId }).select("name status category language createdAt").sort({ createdAt: -1 }).lean(),
        ChatbotFlowModel.find({ userId }).select("name status analytics updatedAt createdAt").sort({ updatedAt: -1 }).lean(),
        cachedValue(`contacts-total:${userId}`, 60_000, () => ContactModel.countDocuments({ userId }).exec()),
        CreditTransactionModel.find({ userId }).sort({ createdAt: -1 }).limit(50).lean(),
        (async () => await fastConversations(userId, { limit: "50" }) ??
          capture(legacyConversations, { ...req, query: { limit: "50" } } as unknown as AuthRequest))(),
      ]);
      if (!user) throw new Error("User not found");
       const storedCampaignCounts = new Map();
      const facebookStatus = await capture(facebookConnectionStatus, req);
      const recoveryStatus = !user.metaWabaConnected ? await capture(facebookRecoveryStatus, req) : undefined;
      let phoneDataError: string | null = null;
      const phoneData = facebookStatus.credentialReadable
        ? await cachedValue(`dashboard-phone-current:${userId}`, 30_000, async () =>
            await capture(getCurrentPhoneNumber, req) as { numbers: Array<Record<string, unknown>> },
          ).catch(() => {
            phoneDataError = "Live WhatsApp account details are temporarily unavailable.";
            return { numbers: [] as Array<Record<string, unknown>> };
          })
        : { numbers: [] as Array<Record<string, unknown>> };
      return {
        statsData,
        campaignsData: { campaigns: campaigns.map(c => ({ ...c, id: String(c._id), stats: statsForCampaign(c, storedCampaignCounts),
          templateName: (c.templateId as any)?.name ?? null })) },
        templatesData: { templates: templates.map(t => ({ ...t, id: String(t._id) })) },
        flowsData: { flows: flows.map(f => ({ ...f, id: String(f._id) })) },
        contactsData: { total: contactsTotal },
        conversationsData: conversations,
        billingData: { balance: user.creditBalance ?? 0, transactions: transactions.map(t => ({ ...t, id: String(t._id) })) },
        counts: { campaigns: campaigns.length, templates: templates.length, flows: flows.length, contacts: contactsTotal },
        facebookStatus,
        recoveryStatus,
        waSetupStatus: { connected: user.waOnboarding?.state === "connected",
          state: user.waOnboarding?.state ?? "signup_complete", status: user.waStatus,
          quality: user.waQuality, tier: user.waTier, phoneNumberId: user.metaPhoneNumberId },
        phoneData,
        phoneDataError,
      };
    });
    res.json(summary);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : "Dashboard summary failed" });
  }
});
export default router;
