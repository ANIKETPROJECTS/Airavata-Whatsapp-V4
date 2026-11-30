import { Router } from "express";
import { authenticate, type AuthRequest } from "../middlewares/authenticate";
import { getDailyMessagingUsage } from "../lib/messagingLimit";
import { GetDailyMessagingUsageResponse } from "@workspace/api-zod";

const router = Router();

router.get("/messaging-usage/today", authenticate, async (req: AuthRequest, res) => {
  try {
    const usage = await getDailyMessagingUsage(req.user!.userId);
    res.json(GetDailyMessagingUsageResponse.parse(usage));
  } catch (error) {
    req.log?.error?.(error, "Unable to load daily WhatsApp messaging usage");
    res.status(500).json({ error: "Unable to load today's WhatsApp usage" });
  }
});

export default router;
