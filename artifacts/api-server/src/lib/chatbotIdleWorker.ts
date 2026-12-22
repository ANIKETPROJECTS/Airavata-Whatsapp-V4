import mongoose from "mongoose";
import { logger } from "./logger";
import { runWithTenant } from "./tenantDatabase";
import { completeIdleChatbotExecutionsForTenant } from "./chatbotExecutionStats";
import { UserModel } from "../models/User";

let running = false;

export async function processIdleChatbotExecutions() {
  if (running) return 0;
  running = true;
  try {
    const users = await UserModel.find({
      active: { $ne: false },
      accountType: { $ne: "sub_user" },
    }).select("_id").lean();
    let completed = 0;
    for (const user of users) {
      const userId = user._id as mongoose.Types.ObjectId;
      try {
        completed += await runWithTenant(String(userId), () =>
          completeIdleChatbotExecutionsForTenant(userId),
        );
      } catch (error) {
        logger.warn(
          { userId: String(userId), err: error },
          "Could not complete idle chatbot runs for tenant",
        );
      }
    }
    if (completed > 0) {
      logger.info({ completed }, "Completed chatbot runs after the idle timeout");
    }
    return completed;
  } finally {
    running = false;
  }
}

export function startChatbotIdleWorker() {
  const interval = setInterval(() => {
    processIdleChatbotExecutions().catch((error) =>
      logger.error({ err: error }, "Chatbot idle worker iteration failed"),
    );
  }, 60_000);
  interval.unref();
  void processIdleChatbotExecutions().catch((error) =>
    logger.error({ err: error }, "Initial chatbot idle sweep failed"),
  );
  return interval;
}
