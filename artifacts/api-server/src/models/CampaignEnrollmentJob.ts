import { Schema, type InferSchemaType } from "mongoose";
import { tenantModel } from "../lib/tenantDatabase";

const campaignEnrollmentJobSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    campaignId: { type: Schema.Types.ObjectId, ref: "Campaign", required: true, index: true },
    contactIds: [{ type: Schema.Types.ObjectId, ref: "Contact" }],
    processedCount: { type: Number, default: 0 },
    status: {
      type: String,
      enum: ["QUEUED", "PROCESSING", "COMPLETED"],
      default: "QUEUED",
      index: true,
    },
    leaseExpiresAt: { type: Date, index: true },
  },
  { timestamps: true },
);

campaignEnrollmentJobSchema.index({ userId: 1, status: 1, leaseExpiresAt: 1 });

export type CampaignEnrollmentJob = InferSchemaType<typeof campaignEnrollmentJobSchema>;
export const CampaignEnrollmentJobModel = tenantModel<CampaignEnrollmentJob>(
  "CampaignEnrollmentJob",
  campaignEnrollmentJobSchema,
);
