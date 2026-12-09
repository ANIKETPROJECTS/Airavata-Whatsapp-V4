import mongoose from "mongoose";
import { ChatbotFlowModel } from "../models/ChatbotFlow";
import { ChatbotExecutionModel } from "../models/ChatbotExecution";
import { ContactModel } from "../models/Contact";

export const CHATBOT_EXECUTION_IDLE_TIMEOUT_MS = 60 * 60 * 1000;

export async function completeIdleChatbotExecutionsForTenant(
  userId: mongoose.Types.ObjectId,
  flowId?: mongoose.Types.ObjectId,
): Promise<number> {
  const idleCutoff = new Date(Date.now() - CHATBOT_EXECUTION_IDLE_TIMEOUT_MS);
  const staleRuns = await ChatbotExecutionModel.find({
    userId,
    status: "ACTIVE",
    lastActivityAt: { $lte: idleCutoff },
    ...(flowId ? { flowId } : {}),
  })
    .select("_id flowId")
    .limit(1000)
    .lean();
  if (staleRuns.length === 0) return 0;

  const runsByFlow = new Map<string, mongoose.Types.ObjectId[]>();
  for (const run of staleRuns) {
    const key = String(run.flowId);
    const ids = runsByFlow.get(key) ?? [];
    ids.push(run._id);
    runsByFlow.set(key, ids);
  }

  let completedTotal = 0;
  for (const [flowIdString, executionIds] of runsByFlow) {
    const currentFlowId = new mongoose.Types.ObjectId(flowIdString);
    const updated = await ChatbotExecutionModel.updateMany(
      {
        _id: { $in: executionIds },
        userId,
        flowId: currentFlowId,
        status: "ACTIVE",
        lastActivityAt: { $lte: idleCutoff },
      },
      { $set: { status: "COMPLETED", endedAt: new Date() } },
      { timestamps: false },
    );
    completedTotal += updated.modifiedCount;
    if (updated.modifiedCount > 0) {
      await ChatbotFlowModel.updateOne(
        { _id: currentFlowId, userId },
        { $inc: { "analytics.completed": updated.modifiedCount } },
        { timestamps: false },
      );
    }

    const completedIds = await ChatbotExecutionModel.distinct("_id", {
      _id: { $in: executionIds },
      userId,
      flowId: currentFlowId,
      status: "COMPLETED",
    });
    if (completedIds.length) {
      await ContactModel.updateMany(
        { userId, "chatbotSession.executionId": { $in: completedIds.map(String) } },
        { $unset: { chatbotSession: 1 } },
        { timestamps: false },
      );
    }
  }

  return completedTotal;
}

export interface ChatbotExecutionStats {
  triggered: number;
  completed: number;
  active: number;
  interrupted: number;
  stopped: number;
  failed: number;
}

const EMPTY_STATS: ChatbotExecutionStats = {
  triggered: 0,
  completed: 0,
  active: 0,
  interrupted: 0,
  stopped: 0,
  failed: 0,
};

export async function getChatbotExecutionStats(
  userId: mongoose.Types.ObjectId,
  flowIds: mongoose.Types.ObjectId[],
): Promise<Map<string, ChatbotExecutionStats>> {
  const statsByFlow = new Map<string, ChatbotExecutionStats>();
  if (flowIds.length === 0) return statsByFlow;

  const rows = await ChatbotExecutionModel.aggregate<{
    _id: mongoose.Types.ObjectId;
    triggered: number;
    completed: number;
    active: number;
    interrupted: number;
    stopped: number;
    failed: number;
  }>([
    { $match: { userId, flowId: { $in: flowIds } } },
    {
      $group: {
        _id: "$flowId",
        triggered: { $sum: 1 },
        completed: { $sum: { $cond: [{ $eq: ["$status", "COMPLETED"] }, 1, 0] } },
        active: { $sum: { $cond: [{ $eq: ["$status", "ACTIVE"] }, 1, 0] } },
        interrupted: { $sum: { $cond: [{ $eq: ["$status", "INTERRUPTED"] }, 1, 0] } },
        stopped: { $sum: { $cond: [{ $eq: ["$status", "STOPPED"] }, 1, 0] } },
        failed: { $sum: { $cond: [{ $eq: ["$status", "FAILED"] }, 1, 0] } },
      },
    },
  ]);

  for (const row of rows) {
    statsByFlow.set(String(row._id), {
      triggered: row.triggered ?? 0,
      completed: row.completed ?? 0,
      active: row.active ?? 0,
      interrupted: row.interrupted ?? 0,
      stopped: row.stopped ?? 0,
      failed: row.failed ?? 0,
    });
  }

  return statsByFlow;
}

export function mergeChatbotExecutionStats(
  stored: { triggered?: number; completed?: number } | null | undefined,
  current: ChatbotExecutionStats | undefined,
): ChatbotExecutionStats {
  const stats = current ?? EMPTY_STATS;
  return {
    ...stats,
    // Keep any pre-history lifetime counts while correcting counters from
    // actual run records whenever those records provide a higher value.
    triggered: Math.max(stored?.triggered ?? 0, stats.triggered),
    completed: Math.max(stored?.completed ?? 0, stats.completed),
  };
}