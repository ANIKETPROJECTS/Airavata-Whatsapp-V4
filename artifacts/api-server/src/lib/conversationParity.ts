import mongoose from "mongoose";
import type { Response } from "express";
import type { AuthRequest } from "../middlewares/authenticate";
import { legacyConversations } from "../routes/conversations";
import { fastConversations } from "./fastConversations";
import { runWithTenant } from "./tenantDatabase";

export async function compareConversationPaths(userId: string, includeRepairIds = false) {
  return runWithTenant(userId, async () => {
    const session = await mongoose.startSession();
    try {
    return await session.withTransaction(async () => {
    const frozenNow = Date.now();
    const query = { limit: "1000000" };
    let legacy: any;
    const response = { json(value: unknown) { legacy = value; }, status() { return this; } } as unknown as Response;
    await legacyConversations({ user: { userId }, query } as unknown as AuthRequest, response, 1000000, session, frozenNow);
    const fast = await fastConversations(new mongoose.Types.ObjectId(userId), query, true, session, frozenNow);
    // JSON normalizes the Date representation exactly as the HTTP response does.
    const oldRows = JSON.parse(JSON.stringify(legacy));
    const newRows = JSON.parse(JSON.stringify(fast));
    if (!oldRows?.conversations || !newRows?.conversations) {
      throw new Error("Conversation parity could not load both paths");
    }
    const differences: string[] = [];
    const fieldDifferences: Record<string, number> = {};
    const repairIds = new Set<string>();
    const fastById = new Map(newRows.conversations.map((row: any) => [row.id, row]));
    const oldById = new Map(oldRows.conversations.map((row: any) => [row.id, row]));
    for (const old of oldRows.conversations) {
      const current = fastById.get(old.id) as any;
      if (!current) { fieldDifferences.missingSummary = (fieldDifferences.missingSummary ?? 0) + 1; repairIds.add(old.id); continue; }
      for (const field of Object.keys(old)) if (JSON.stringify(old[field]) !== JSON.stringify(current[field])) {
        fieldDifferences[field] = (fieldDifferences[field] ?? 0) + 1;
        repairIds.add(old.id);
      }
    }
    for (const current of newRows.conversations) {
      if (!oldById.has(current.id)) {
        fieldDifferences.extraSummary = (fieldDifferences.extraSummary ?? 0) + 1;
        repairIds.add(current.id);
      }
    }
    if (oldRows.total !== newRows.total) differences.push("total");
    if (JSON.stringify(oldRows.tabCounts) !== JSON.stringify(newRows.tabCounts)) differences.push("tabCounts");
    const length = Math.max(oldRows.conversations.length, newRows.conversations.length);
    for (let i = 0; i < length; i++) {
      if (JSON.stringify(oldRows.conversations[i]) !== JSON.stringify(newRows.conversations[i])) {
        differences.push(`row:${i}`);
        if (differences.length >= 10) break;
      }
    }
    return { matches: differences.length === 0, conversations: length, differences, fieldDifferences,
      ...(includeRepairIds ? { repairIds: [...repairIds] } : {}),
      comparedAt: new Date(), readConcern: "snapshot" };
    }, { readConcern: { level: "snapshot" }, readPreference: "primary" });
    } finally { await session.endSession(); }
  });
}
