import mongoose from "mongoose";
import { computeContactSummaries } from "./conversationSummary";
import { getTenantConnection, runWithTenant } from "./tenantDatabase";

const PARITY_BATCH_SIZE = 50;
const SUMMARY_FIELDS = [
  "lastMessageAt",
  "lastMessageBody",
  "lastMessageText",
  "lastMessageDirection",
  "lastMessageType",
  "unreadCount",
  "conversationLastInboundAt",
  "conversationLastTemplateAt",
] as const;

function comparable(value: unknown) {
  if (value instanceof Date) return value.getTime();
  return value == null ? null : value;
}

function sameValue(left: unknown, right: unknown) {
  return Object.is(comparable(left), comparable(right));
}

export async function compareConversationPaths(userId: string, includeRepairIds = false) {
  return runWithTenant(userId, async () => {
    const db = getTenantConnection().db!;
    const tenantUserId = new mongoose.Types.ObjectId(userId);
    const session = await mongoose.startSession();
    const repairIds = new Set<string>();
    const fieldDifferences: Record<string, number> = {};
    let conversationCount = 0;
    let lastId: mongoose.Types.ObjectId | undefined;

    try {
      while (true) {
        const batch = await session.withTransaction(async () => {
          const contacts = await db.collection("contacts")
            .find({ userId: tenantUserId, ...(lastId ? { _id: { $gt: lastId } } : {}) }, { session })
            .sort({ _id: 1 })
            .limit(PARITY_BATCH_SIZE)
            .toArray();
          if (!contacts.length) return null;

          const expectedRows = await computeContactSummaries(db, contacts, session);
          const expectedById = new Map(expectedRows.map(row => [String(row._id), row]));
          const batchRepairIds: string[] = [];
          const batchFieldDifferences: Record<string, number> = {};

          for (const contact of contacts) {
            const expected = expectedById.get(String(contact._id));
            let differs = false;
            for (const field of SUMMARY_FIELDS) {
              let expectedValue: unknown = expected?.[field];
              if (field === "lastMessageText" && expected) {
                expectedValue = String(expected.lastMessageBody ?? "").slice(0, 100);
              }
              if (!sameValue(contact[field], expectedValue)) {
                differs = true;
                batchFieldDifferences[field] = (batchFieldDifferences[field] ?? 0) + 1;
              }
            }
            if (differs) batchRepairIds.push(String(contact._id));
          }

          return {
            lastId: contacts.at(-1)!._id as mongoose.Types.ObjectId,
            conversationCount: expectedRows.length,
            repairIds: batchRepairIds,
            fieldDifferences: batchFieldDifferences,
          };
        }, { readConcern: { level: "snapshot" }, readPreference: "primary" });

        if (!batch) break;
        lastId = batch.lastId;
        conversationCount += batch.conversationCount;
        for (const id of batch.repairIds) repairIds.add(id);
        for (const [field, count] of Object.entries(batch.fieldDifferences)) {
          fieldDifferences[field] = (fieldDifferences[field] ?? 0) + count;
        }
      }

      const differences = Object.keys(fieldDifferences).slice(0, 10);
      return {
        matches: repairIds.size === 0,
        conversations: conversationCount,
        differences,
        fieldDifferences,
        ...(includeRepairIds ? { repairIds: [...repairIds] } : {}),
        comparedAt: new Date(),
        readConcern: "snapshot-batches",
      };
    } finally {
      await session.endSession();
    }
  });
}
