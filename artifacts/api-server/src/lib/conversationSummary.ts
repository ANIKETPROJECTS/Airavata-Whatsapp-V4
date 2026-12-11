import type { mongo } from "mongoose";
type Db = mongo.Db;
type Document = mongo.Document;
type ObjectId = mongo.ObjectId;
import { logger } from "./logger";

export const CONVERSATION_MIGRATION = "conversations_backfill_v1";

// Uses the same sort and activity predicates as the legacy conversation route.
// The extra full body preserves its API contract; lastMessageText is a preview.
export async function summarizeContacts(db: Db, contacts: Document[]) {
  if (!contacts.length) return;
  const rows = await db.collection("messages").aggregate([
    { $match: { contactId: { $in: contacts.map(c => c._id) }, userId: contacts[0]!.userId } },
    { $sort: { createdAt: -1 } },
    { $lookup: { from: "contacts", localField: "contactId", foreignField: "_id", as: "owner" } },
    { $unwind: "$owner" },
    { $group: {
      _id: "$contactId",
      lastMessageAt: { $first: "$createdAt" },
      lastMessageBody: { $first: { $ifNull: ["$body", ""] } },
      lastMessageDirection: { $first: "$direction" },
      lastMessageType: { $first: { $ifNull: ["$mediaType", "text"] } },
      conversationLastInboundAt: { $max: { $cond: [{ $eq: ["$direction", "INBOUND"] }, "$createdAt", null] } },
      conversationLastTemplateAt: { $max: { $cond: [
        { $and: [
          { $eq: ["$direction", "OUTBOUND"] },
          { $in: ["$status", ["SENT", "DELIVERED", "READ"]] },
          { $or: [
            { $ne: [{ $ifNull: ["$templateId", null] }, null] },
            { $ne: [{ $ifNull: ["$externalMessageId", null] }, null] },
          ] },
        ] },
        { $ifNull: ["$sentAt", "$createdAt"] }, null,
      ] } },
      unreadCount: { $sum: { $cond: [
        { $and: [
          { $eq: ["$direction", "INBOUND"] },
          { $gt: ["$createdAt", { $ifNull: ["$owner.lastReadAt", new Date(0)] }] },
        ] }, 1, 0,
      ] } },
    } },
  ]).toArray();
  const byId = new Map(contacts.map(c => [String(c._id), c]));
  const operations = rows.map(row => {
    const snapshot = byId.get(String(row._id))!;
    const { _id, ...summary } = row;
    return { updateOne: {
      // Compare-and-set protects both incoming messages and concurrent reads.
      // A newer revision or lastReadAt means the live writer owns the summary.
      filter: {
        _id, userId: snapshot.userId,
        conversationRevision: Object.hasOwn(snapshot, "conversationRevision") ? snapshot.conversationRevision : { $exists: false },
        lastReadAt: Object.hasOwn(snapshot, "lastReadAt") ? snapshot.lastReadAt : { $exists: false },
        $or: [{ lastMessageAt: { $exists: false } }, { lastMessageAt: { $lte: row.lastMessageAt } }],
      },
      update: { $set: { ...summary, lastMessageText: String(row.lastMessageBody).slice(0, 100) } },
    } };
  });
  if (operations.length) await db.collection("contacts").bulkWrite(operations, { ordered: false });
}

export async function refreshMessageContacts(db: Db, pairs: Array<{ userId: ObjectId; contactId: ObjectId }>) {
  for (const pair of new Map(pairs.map(p => [String(p.contactId), p])).values()) {
    try {
      // Each persisted message/status change advances the CAS token first.
      await db.collection("contacts").updateOne(
        { _id: pair.contactId, userId: pair.userId }, { $inc: { conversationRevision: 1 } },
      );
      const contact = await db.collection("contacts").findOne({ _id: pair.contactId, userId: pair.userId });
      if (contact) await summarizeContacts(db, [contact]);
    } catch (err) {
      // Never leave a tenant on an unreliable fast path after a failed update.
      await db.collection("_migrations").updateOne(
        { name: CONVERSATION_MIGRATION }, { $set: { done: false } }, { upsert: true },
      ).catch(() => undefined);
      logger.error({ err }, "Conversation summary refresh failed; legacy path retained");
    }
  }
}
