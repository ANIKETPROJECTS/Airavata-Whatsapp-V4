import { Schema, type InferSchemaType } from "mongoose";
import { tenantModel } from "../lib/tenantDatabase";
import { refreshMessageContacts } from "../lib/conversationSummary";

const messageSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    contactId: { type: Schema.Types.ObjectId, ref: "Contact", required: true, index: true },
    campaignId: { type: Schema.Types.ObjectId, ref: "Campaign" },
    direction: { type: String, enum: ["OUTBOUND", "INBOUND"], required: true },
    body: { type: String },
    mediaType: { type: String }, // "image" | "document" | "video" | "audio"
    mediaUrl: { type: String },  // public URL from Meta (for display)
    mediaId: { type: String },   // Meta media object ID
    mediaFilename: { type: String },
    templateId: { type: Schema.Types.ObjectId, ref: "Template" },
    sentByUserId: { type: Schema.Types.ObjectId, ref: "User" },
    sentByName: { type: String, trim: true },
    whatsappMessageId: { type: String, index: true },
    externalMessageId: { type: String },
    externalRequestHash: { type: String },
    isAiSmartBotReply: { type: Boolean, default: false },
    status: {
      type: String,
      enum: ["QUEUED", "SENT", "DELIVERED", "READ", "FAILED", "RECEIVED"],
      default: "QUEUED",
    },
    failureReason: { type: String },
    metaErrorCode: { type: Number },
    metaErrorTitle: { type: String },
    metaErrorDetails: { type: String },
    metaFbTraceId: { type: String },
    sentAt: { type: Date },
    deliveredAt: { type: Date },
    readAt: { type: Date },
    // WhatsApp Flow response data (populated when type = interactive/nfm_reply)
    flowData: { type: Schema.Types.Mixed },
    flowId: { type: Schema.Types.ObjectId, ref: "Flow" },
  },
  { timestamps: true },
);

// Only externally ingested messages set this field. Its sparse unique index
// makes concurrent AutoGamma retries atomic without changing legacy messages.
messageSchema.index({ externalMessageId: 1 }, { unique: true, sparse: true });
messageSchema.index({ userId: 1, contactId: 1, createdAt: -1 });
messageSchema.index({ userId: 1, createdAt: -1, _id: -1 });
messageSchema.index({ userId: 1, direction: 1, updatedAt: 1, _id: 1 });

messageSchema.post("save", async function (doc) {
  await refreshMessageContacts(this.collection.conn!.db!, [{ userId: doc.userId, contactId: doc.contactId }]);
});
messageSchema.post("insertMany", async function (this: any, docs: any) {
  await refreshMessageContacts(this.db.db!, docs.map((doc: any) => ({ userId: doc.userId, contactId: doc.contactId })));
});
// Capture affected IDs before status changes (including failure webhooks).
for (const operation of ["updateOne", "updateMany", "findOneAndUpdate"] as const) {
  messageSchema.pre(operation, async function () {
    (this as any).cast(this.model);
    (this as any)._summaryPairs = await this.model.collection.find(
      this.getFilter(), { projection: { userId: 1, contactId: 1 } },
    ).toArray();
  });
  messageSchema.post(operation, async function () {
    const pairs = (this as any)._summaryPairs ?? [];
    // Upserts have no preimage; include the newly inserted message as well.
    const found = await this.model.collection.find(
      this.getFilter(), { projection: { userId: 1, contactId: 1 } },
    ).toArray();
    await refreshMessageContacts(this.model.db.db!, [...pairs, ...found]);
  });
}

export type Message = InferSchemaType<typeof messageSchema>;

export const MessageModel = tenantModel<InferSchemaType<typeof messageSchema>>("Message", messageSchema);
