import assert from "node:assert/strict";
import test from "node:test";
import type { Types } from "mongoose";
import { refreshMessageContacts, summarizeContacts } from "./conversationSummary";

test("a message arriving during backfill keeps the live last message and unread count", async () => {
  const userId = "user-id" as unknown as Types.ObjectId;
  const contactId = "contact-id" as unknown as Types.ObjectId;
  const readAt = new Date("2026-12-11T10:00:00.000Z");
  const oldAt = new Date("2026-12-11T10:01:00.000Z");
  const newAt = new Date("2026-12-11T10:02:00.000Z");
  const contact = {
    _id: contactId,
    userId,
    conversationRevision: 1,
    lastReadAt: readAt,
    lastMessageAt: oldAt,
    lastMessageBody: "older outbound",
    unreadCount: 0,
  };
  const messages: Array<{
    contactId: typeof contactId;
    userId: typeof userId;
    direction: "INBOUND" | "OUTBOUND";
    body: string;
    createdAt: Date;
  }> = [
    { contactId, userId, direction: "OUTBOUND", body: "older outbound", createdAt: oldAt },
  ];
  let injectInboundDuringFirstScan = true;

  const summarizeFromMessages = () => {
    const ordered = [...messages].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const latest = ordered[0]!;
    const inbound = messages.filter((message) => message.direction === "INBOUND");
    return {
      _id: contactId,
      lastMessageAt: latest.createdAt,
      lastMessageBody: latest.body,
      lastMessageDirection: latest.direction,
      lastMessageType: "text",
      conversationLastInboundAt: inbound.reduce<Date | null>(
        (latestInbound, message) =>
          !latestInbound || message.createdAt > latestInbound ? message.createdAt : latestInbound,
        null,
      ),
      conversationLastTemplateAt: null,
      unreadCount: inbound.filter((message) => message.createdAt > contact.lastReadAt).length,
    };
  };

  const db = {
    collection(name: string) {
      if (name === "messages") {
        return {
          aggregate: () => ({
            toArray: async () => {
              const staleSnapshotRows = [summarizeFromMessages()];
              if (injectInboundDuringFirstScan) {
                injectInboundDuringFirstScan = false;
                messages.push({
                  contactId,
                  userId,
                  direction: "INBOUND",
                  body: "inbound during backfill",
                  createdAt: newAt,
                });
                await refreshMessageContacts(db as never, [{ userId, contactId }]);
              }
              return staleSnapshotRows;
            },
          }),
        };
      }

      if (name === "contacts") {
        return {
          updateOne: async () => {
            contact.conversationRevision += 1;
            return { matchedCount: 1 };
          },
          findOne: async () => ({ ...contact }),
          bulkWrite: async (operations: Array<{ updateOne: { filter: Record<string, any>; update: { $set: Record<string, unknown> } } }>) => {
            for (const { updateOne } of operations) {
              const { filter, update } = updateOne;
              const expectedRevision = filter.conversationRevision;
              const expectedReadAt = filter.lastReadAt as Date;
              const currentLastMessageAt = contact.lastMessageAt;
              const messageTimeMatches = filter.$or.some((condition: Record<string, any>) => {
                if (condition.lastMessageAt?.$exists === false) return !currentLastMessageAt;
                return Boolean(
                  condition.lastMessageAt?.$lte &&
                  currentLastMessageAt &&
                  currentLastMessageAt <= condition.lastMessageAt.$lte,
                );
              });
              if (
                expectedRevision !== contact.conversationRevision ||
                expectedReadAt.getTime() !== contact.lastReadAt.getTime() ||
                !messageTimeMatches
              ) continue;
              Object.assign(contact, update.$set);
            }
            return { matchedCount: 1 };
          },
        };
      }

      return { updateOne: async () => ({ matchedCount: 1 }) };
    },
  };

  const staleBackfillSnapshot = {
    ...contact,
    lastReadAt: new Date(contact.lastReadAt),
    lastMessageAt: new Date(contact.lastMessageAt),
  };
  await summarizeContacts(db as never, [staleBackfillSnapshot as never]);

  assert.equal(contact.conversationRevision, 2);
  assert.equal(contact.lastMessageBody, "inbound during backfill");
  assert.equal(contact.lastMessageAt.getTime(), newAt.getTime());
  assert.equal(contact.unreadCount, 1);
});

test("backfill removes stale conversation fields when a contact has no messages", async () => {
  const userId = "user-id" as unknown as Types.ObjectId;
  const contactId = "contact-id" as unknown as Types.ObjectId;
  const contact: Record<string, unknown> = {
    _id: contactId,
    userId,
    lastMessageAt: new Date("2026-12-11T10:00:00.000Z"),
    lastMessageBody: "deleted message",
    lastMessageText: "deleted message",
    unreadCount: 1,
  };
  const db = {
    collection(name: string) {
      if (name === "messages") {
        return { aggregate: () => ({ toArray: async () => [] }) };
      }
      return {
        bulkWrite: async (operations: Array<{ updateOne: { update: { $unset?: Record<string, unknown> } } }>) => {
          for (const operation of operations) {
            for (const field of Object.keys(operation.updateOne.update.$unset ?? {})) {
              delete contact[field];
            }
          }
          return { matchedCount: operations.length };
        },
      };
    },
  };

  await summarizeContacts(db as never, [contact as never]);

  assert.equal("lastMessageAt" in contact, false);
  assert.equal("lastMessageBody" in contact, false);
  assert.equal("lastMessageText" in contact, false);
  assert.equal("unreadCount" in contact, false);
});
