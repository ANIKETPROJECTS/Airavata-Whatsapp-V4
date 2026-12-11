import mongoose from "mongoose";
import { setTimeout as pause } from "node:timers/promises";
import { CONVERSATION_MIGRATION, summarizeContacts } from "./conversationSummary";
import { logger } from "./logger";
import { compareConversationPaths } from "./conversationParity";
import { watchConversationSummaries } from "./conversationSummaryWatch";

// Additive only: never syncIndexes(), drop, replace, or delete existing data.
export async function runPerformanceMigrations() {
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
        ["contacts", { userId: 1, lastMessageAt: -1 }],
        ["contacts", { userId: 1, createdAt: -1 }],
        ["campaignrecipients", { userId: 1, campaignId: 1, status: 1 }],
        ["campaignsends", { userId: 1, campaignId: 1, status: 1 }],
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
      if (await db.collection("_migrations").findOne({ name: CONVERSATION_MIGRATION, done: true })) continue;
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
