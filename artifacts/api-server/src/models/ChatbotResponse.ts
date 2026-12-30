import { Schema, type InferSchemaType } from "mongoose";
import { tenantModel } from "../lib/tenantDatabase";

const chatbotResponseSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    flowId: { type: Schema.Types.ObjectId, ref: "ChatbotFlow", required: true },
    executionId: { type: Schema.Types.ObjectId, ref: "ChatbotExecution", required: true },
    contactId: { type: Schema.Types.ObjectId, ref: "Contact", required: true },
    submittedAt: { type: Date, required: true, default: Date.now },
    answers: { type: Schema.Types.Mixed, required: true, default: {} },
    status: { type: String, enum: ["IN_PROGRESS", "COMPLETED"] },
  },
  { timestamps: true },
);

chatbotResponseSchema.index({ userId: 1, flowId: 1, submittedAt: -1 });
chatbotResponseSchema.index({ userId: 1, executionId: 1 }, { unique: true });

export type ChatbotResponseRecord = InferSchemaType<typeof chatbotResponseSchema>;
export const ChatbotResponseModel = tenantModel<ChatbotResponseRecord>(
  "ChatbotResponse",
  chatbotResponseSchema,
);
