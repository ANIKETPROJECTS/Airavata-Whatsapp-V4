import mongoose from "mongoose";
import { getTenantConnection } from "./tenantDatabase";
import { CONVERSATION_MIGRATION } from "./conversationSummary";
import { deriveConversationTabState } from "./conversationTabState";

export async function fastConversations(userId: mongoose.Types.ObjectId, query: Record<string, unknown>, verification = false, session?: mongoose.mongo.ClientSession, frozenNow?: number) {
  if (!verification && process.env.FAST_CONVERSATIONS?.toLowerCase() === "false") return null;
  const db = getTenantConnection().db!;
  if (!verification && !await db.collection("_migrations").findOne({ name: CONVERSATION_MIGRATION, done: true })) return null;
  const now = new Date(frozenNow ?? Date.now());
  const cutoff = new Date(now.getTime() - 86_400_000);
  const tabExpression = {
    $switch: {
      branches: [
        { case: { $and: [
          { $ne: [{ $ifNull: ["$conversationLastInboundAt", null] }, null] },
          { $gte: ["$conversationLastInboundAt", { $ifNull: ["$conversationLastTemplateAt", new Date(0)] }] },
        ] }, then: { $cond: [{ $gt: ["$conversationLastInboundAt", cutoff] }, "OPEN", "CLOSED"] } },
        { case: { $ne: [{ $ifNull: ["$conversationLastTemplateAt", null] }, null] },
          then: { $cond: [{ $gt: ["$conversationLastTemplateAt", cutoff] }, "SENT", "CLOSED"] } },
      ],
      default: { $cond: [{ $eq: ["$chatState", "CLOSED"] }, "CLOSED", "OTHER"] },
    },
  };
  const dateFilter: Record<string, Date> = {};
  for (const [parameter, operator] of [["from", "$gte"], ["to", "$lte"]]) {
    if (typeof query[parameter!] === "string" && !Number.isNaN(Date.parse(query[parameter!] as string))) {
      dateFilter[operator!] = new Date(query[parameter!] as string);
    }
  }
  const match: Record<string, unknown> = { userId, lastMessageAt: { $exists: true, ...dateFilter } };
  if (typeof query.contactId === "string" && query.contactId) {
    match._id = mongoose.isValidObjectId(query.contactId)
      ? new mongoose.Types.ObjectId(query.contactId)
      : null;
  }
  const filtered: Record<string, unknown>[] = [];
  if (typeof query.tab === "string" && query.tab) filtered.push({ tabState: query.tab.toUpperCase() });
  if (typeof query.search === "string" && query.search.trim()) {
    const regex = query.search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    filtered.push({ $or: [{ contactName: { $regex: regex, $options: "i" } }, { phone: { $regex: regex, $options: "i" } }] });
  }
  const pageMatch: Record<string, unknown>[] = [];
  if (typeof query.beforeAt === "string" && !Number.isNaN(Date.parse(query.beforeAt))) {
    const date = new Date(query.beforeAt);
    pageMatch.push({ $or: [
      { lastMessageAt: { $lt: date } },
      ...(typeof query.beforeId === "string" && mongoose.isValidObjectId(query.beforeId)
        ? [{ lastMessageAt: date, _id: { $lt: new mongoose.Types.ObjectId(query.beforeId) } }] : []),
    ] });
  }
  const limit = Math.min(Math.max(Number(query.limit) || 50, 1), verification ? 1000000 : 100);
  const [result] = await db.collection("contacts").aggregate([
    { $match: match },
    { $project: { name: 1, phone: 1, chatState: 1, lastMessageAt: 1, lastMessageBody: 1,
      unreadCount: 1, conversationLastInboundAt: 1, conversationLastTemplateAt: 1 } },
    { $set: { tabState: tabExpression, contactName: {
      $cond: [{ $and: [{ $ne: ["$name", "$phone"] }, { $ne: ["$name", ""] }] }, "$name", "Unnamed contact"],
    } } },
    { $facet: {
      tabCounts: [{ $group: { _id: "$tabState", count: { $sum: 1 } } }],
      total: [...(filtered.length ? [{ $match: { $and: filtered } }] : []), { $count: "value" }],
      page: [
        ...(filtered.length || pageMatch.length ? [{ $match: { $and: [...filtered, ...pageMatch] } }] : []),
        { $sort: { lastMessageAt: -1, _id: -1 } }, { $skip: Math.max(0, Number(query.skip) || 0) }, { $limit: limit + 1 },
        { $project: { name: 1, phone: 1, contactName: 1, chatState: 1, lastMessageAt: 1, lastMessageBody: 1,
          unreadCount: 1, conversationLastInboundAt: 1, conversationLastTemplateAt: 1 } },
      ],
    } },
  ], { session }).toArray();
  const rows = result!.page;
  const conversations = rows.slice(0, limit).map((c: Record<string, any>) => {
    const tabState = deriveConversationTabState(
      c.conversationLastInboundAt?.getTime() ?? null, c.conversationLastTemplateAt?.getTime() ?? null,
      now.getTime(), c.chatState === "CLOSED",
    );
    return {
      id: String(c._id), contactId: String(c._id), contactName: c.contactName,
      contactPhone: c.phone ?? "", lastMessage: c.lastMessageBody ?? "", lastMessageAt: c.lastMessageAt,
      unread: c.unreadCount ?? 0,
      status: tabState === "CLOSED" ? "Closed" : tabState === "SENT" ? "Sent" : tabState === "OPEN" ? "Open" : c.chatState === "CLOSED" ? "Closed" : "Open",
      windowOpen: Boolean(c.conversationLastInboundAt && c.conversationLastInboundAt > cutoff), tabState,
    };
  });
  const counts = new Map(result!.tabCounts.map((r: any) => [r._id, r.count]));
  const last = conversations.at(-1);
  return { conversations, total: result!.total[0]?.value ?? 0,
    tabCounts: { Sent: counts.get("SENT") ?? 0, Open: counts.get("OPEN") ?? 0, Closed: counts.get("CLOSED") ?? 0 },
    nextCursor: rows.length > limit && last ? { beforeAt: last.lastMessageAt, beforeId: last.id } : null };
}
