import type { mongo } from "mongoose";
import { refreshMessageContacts, CONVERSATION_MIGRATION } from "./conversationSummary";
import { logger } from "./logger";

const watched = new Set<string>();
// Keeps summaries correct across multiple app instances, including an older
// instance still serving traffic during a rolling restart.
export function watchConversationSummaries(db: mongo.Db) {
  if (watched.has(db.databaseName)) return;
  watched.add(db.databaseName);
  const stream = db.collection("messages").watch(
    [{ $match: { operationType: { $in: ["insert", "update", "replace"] } } }],
    { fullDocument: "updateLookup" },
  );
  let queue = new Map<string, { userId: mongo.ObjectId; contactId: mongo.ObjectId }>();
  let running = false;
  const flush = async () => {
    if (running || !queue.size) return;
    running = true;
    try {
      while (queue.size) {
        const batch = [...queue.values()].slice(0, 500);
        for (const pair of batch) queue.delete(String(pair.contactId));
        await refreshMessageContacts(db, batch);
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    } catch (err) {
      logger.error({ err }, "Conversation change-stream summary refresh failed");
    } finally { running = false; }
  };
  stream.on("change", change => {
    if (!("fullDocument" in change)) return;
    const doc = change.fullDocument;
    if (!doc?.userId || !doc?.contactId) return;
    queue.set(String(doc.contactId), { userId: doc.userId, contactId: doc.contactId });
    void flush();
  });
  stream.on("error", err => {
    watched.delete(db.databaseName);
    void stream.close().catch(() => undefined);
    // A server without change-stream support still has the model hooks, but
    // cannot promise cross-instance parity: fail safely until revalidated.
    void db.collection("_migrations").updateOne(
      { name: CONVERSATION_MIGRATION },
      {
        $set: { done: false, verificationInvalidatedAt: new Date() },
        $unset: { parity: 1, verificationStartedAt: 1 },
      },
      { upsert: true },
    );
    logger.warn({ err }, "Conversation watcher unavailable; legacy path retained");
  });
}
