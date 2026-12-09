import { Schema, type InferSchemaType } from "mongoose";
import { tenantModel } from "../lib/tenantDatabase";

const campaignCsvImportSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true, index: true },
    campaignId: { type: Schema.Types.ObjectId, required: true, index: true },
    requestId: { type: String, required: true },
    rows: { type: [Schema.Types.Mixed], required: true },
    processedCount: { type: Number, default: 0 },
    attemptCount: { type: Number, default: 0 },
    contactIds: [{ type: Schema.Types.ObjectId, ref: "Contact" }],
    status: {
      type: String,
      enum: ["QUEUED", "PROCESSING", "COMPLETED", "FAILED"],
      default: "QUEUED",
      index: true,
    },
    leaseExpiresAt: { type: Date, index: true },
    error: { type: String },
  },
  { timestamps: true },
);

campaignCsvImportSchema.index({ userId: 1, requestId: 1 }, { unique: true });
campaignCsvImportSchema.index({ userId: 1, status: 1, leaseExpiresAt: 1 });

export type CampaignCsvImport = InferSchemaType<typeof campaignCsvImportSchema>;
export const CampaignCsvImportModel = tenantModel<CampaignCsvImport>(
  "CampaignCsvImport",
  campaignCsvImportSchema,
);
