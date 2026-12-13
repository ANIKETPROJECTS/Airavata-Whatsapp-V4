import mongoose from "mongoose";
import { setTimeout as pause } from "node:timers/promises";
import { CONVERSATION_MIGRATION, summarizeContacts } from "./conversationSummary";
import { logger } from "./logger";
import { compareConversationPaths } from "./conversationParity";
import { watchConversationSummaries } from "./conversationSummaryWatch";

const CAMPAIGN_STATS_MIGRATION = "campaign_stats_reconciled_v1";

// Additive only: never syncIndexes(), drop, replace, or delete existing data.
async function reconcileCampaignStats(db: mongoose.mongo.Db, userId: mongoose.Types.ObjectId) {
  const campaigns = await db.collection("campaigns")
    .find({ userId }, { projection: { _id: 1 } })
    .toArray();
  if (!campaigns.length) return;

  const rows = await db.collection("campaignsends").aggregate<{
    _id: mongoose.Types.ObjectId;
    sent: number;
    delivered: number;
    read: number;
    failed: number;
  }>([
    { $match: { userId } },
    {
      $group: {
        _id: "$campaignId",
        sent: {
          $sum: {
            $cond: [{ $in: ["$status", ["SENT", "DELIVERED", "READ"]] }, 1, 0],
          },
        },
        delivered: {
          $sum: { $cond: [{ $in: ["$status", ["DELIVERED", "READ"]] }, 1, 0] },
        },
        read: { $sum: { $cond: [{ $eq: ["$status", "READ"] }, 1, 0] } },
        failed: { $sum: { $cond: [{ $eq: ["$status", "FAILED"] }, 1, 0] } },
      },
    },
  ]).toArray();
  const counts = new Map(rows.map((row) => [String(row._id), row]));
  await db.collection("campaigns").bulkWrite(
    campaigns.map((campaign) => {
      const totals = counts.get(String(campaign._id));
      return {
        updateOne: {
          filter: { _id: campaign._id, userId },
          update: {
            $set: {
              "stats.sent": totals?.sent ?? 0,
              "stats.delivered": totals?.delivered ?? 0,
              "stats.read": totals?.read ?? 0,
              "stats.failed": totals?.failed ?? 0,
            },
          },
        },
      };
    }),
    { ordered: false },
  );
}

export async function runPerformanceMigrations(options: { verifyCompleted?: boolean } = {}) {
  const verifyCompleted = options.verifyCompleted ?? false;
  const control = mongoose.connection.db!;
  const users = control.collection("users").find(
    { tenantDatabaseName: { $type: "string" } },
    { projection: { tenantDatabaseName: 1 } },
  ).batchSize(500);
  for await (const user of users) {
    try {
      const db = mongoose.connection.getClient().db(user.tenantDatabaseName);
      watchConversationSummaries(db);
      for (const [name, key] of [
        ["messages", { userId: 1, direction: 1, createdAt: -1 }],
        ["messages", { userId: 1, createdAt: -1, _id: -1 }],
        ["messages", { userId: 1, direction: 1, updatedAt: 1, _id: 1 }],
        ["contacts", { userId: 1, lastMessageAt: -1, _id: -1 }],
        ["contacts", { userId: 1, createdAt: -1 }],
        ["campaignrecipients", { userId: 1, campaignId: 1, status: 1 }],
        ["campaignsends", { userId: 1, campaignId: 1, status: 1 }],
        ["campaignrecipients", { userId: 1, campaignId: 1, createdAt: 1, _id: 1 }],
        ["campaignsends", { userId: 1, campaignId: 1, createdAt: 1, _id: 1 }],
      ] as const) {
        const collection = db.collection(name);
        const indexes = await collection.listIndexes().toArray().catch((err) => {
          if (err.codeName === "NamespaceNotFound") return [];
          throw err;
        });
        if (!indexes.some(index => JSON.stringify(index.key) === JSON.stringify(key))) {
          await collection.createIndex(key, { background: true });
        }
      }
      const campaignStatsMarker = await db.collection("_migrations").findOne({
        name: CAMPAIGN_STATS_MIGRATION,
        done: true,
      });
      if (!campaignStatsMarker) {
        await reconcileCampaignStats(db, user._id as mongoose.Types.ObjectId);
        await db.collection("_migrations").updateOne(
          { name: CAMPAIGN_STATS_MIGRATION },
          { $set: { done: true, completedAt: new Date() }, $setOnInsert: { name: CAMPAIGN_STATS_MIGRATION } },
          { upsert: true },
        );
      }
      const existingMarker = await db.collection("_migrations").findOne({
        name: CONVERSATION_MIGRATION,
      });
      const markerWasComplete = existingMarker?.done === true;
      if (markerWasComplete && !verifyCompleted) continue;
      const interruptedStartupVerification = markerWasComplete !== true &&
        existingMarker?.verificationStartedAt != null &&
        existingMarker?.parity?.matches === true &&
        existingMarker?.verificationInvalidatedAt == null;
      if (interruptedStartupVerification) {
        await db.collection("_migrations").updateOne(
          { name: CONVERSATION_MIGRATION },
          {
            $set: { done: true, verificationRestoredAt: new Date() },
            $unset: { verificationStartedAt: 1 },
          },
        );
        logger.info({ userId: String(user._id) }, "Previously verified conversation summaries restored");
        continue;
      }
      const backfillAlreadyDone = markerWasComplete ||
        existingMarker?.backfillDone === true ||
        existingMarker?.verificationStartedAt != null;
      if (markerWasComplete) {
        // Keep the legacy path active until this startup's fresh snapshot check
        // confirms the derived summaries still match.
        await db.collection("_migrations").updateOne(
          { name: CONVERSATION_MIGRATION },
          { $set: { done: false, verificationStartedAt: new Date() } },
        );
      } else if (!backfillAlreadyDone) {
        let after: mongoose.Types.ObjectId | undefined;
        while (true) {
          const contacts = await db.collection("contacts").find({
            userId: user._id, ...(after ? { _id: { $gt: after } } : {}),
          }).sort({ _id: 1 }).limit(500).toArray();
          if (!contacts.length) break;
          await summarizeContacts(db, contacts);
          after = contacts.at(-1)!._id;
          await pause(100);
        }
        await db.collection("_migrations").updateOne(
          { name: CONVERSATION_MIGRATION },
          { $set: { backfillDone: true, backfillCompletedAt: new Date() }, $setOnInsert: { name: CONVERSATION_MIGRATION } },
          { upsert: true },
        );
      } else if (existingMarker?.backfillDone !== true) {
        // Previous versions invalidated a verified marker before parity checks.
        // Its verificationStartedAt proves the summaries were already built.
        await db.collection("_migrations").updateOne(
          { name: CONVERSATION_MIGRATION },
          { $set: { backfillDone: true }, $setOnInsert: { name: CONVERSATION_MIGRATION } },
          { upsert: true },
        );
      }
      let comparison = await compareConversationPaths(String(user._id), true);
      // Catch messages that arrived through another instance while a contact
      // batch was being scanned. Only repair the mismatching contacts.
      for (let attempt = 0; !comparison?.matches && attempt < 5; attempt++) {
        const ids = comparison?.repairIds ?? [];
        for (let offset = 0; offset < ids.length; offset += 500) {
          const contacts = await db.collection("contacts").find({
            userId: user._id, _id: { $in: ids.slice(offset, offset + 500).map(id => new mongoose.Types.ObjectId(id)) },
          }).toArray();
          await summarizeContacts(db, contacts);
          await pause(100);
        }
        comparison = await compareConversationPaths(String(user._id), true);
      }
      if (!comparison) throw new Error("Conversation parity snapshot unavailable");
      const { repairIds: _repairIds, ...parity } = comparison;
      if (!parity.matches) {
        logger.warn({ userId: String(user._id), ...parity }, "Conversation paths differ; legacy path retained");
        continue;
      }
      await db.collection("_migrations").updateOne(
        { name: CONVERSATION_MIGRATION },
        { $set: { done: true, completedAt: new Date(), parity }, $setOnInsert: { name: CONVERSATION_MIGRATION } },
        { upsert: true },
      );
      logger.info({ userId: String(user._id) }, "Conversation background backfill completed");
    } catch (err) {
      logger.error({ err, userId: String(user._id) }, "Performance migration paused; legacy conversations remain available");
    }
    await pause(100);
  }
}
