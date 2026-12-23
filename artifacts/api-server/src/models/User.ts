import { Schema, model, type InferSchemaType } from "mongoose";
import { invalidatePerformanceCache } from "../lib/performanceCache";
const userSchema = new Schema(
  {
    businessName: { type: String, required: true, trim: true },
    accountType: { type: String, enum: ["owner", "sub_user"], default: "owner", index: true },
    parentUserId: { type: Schema.Types.ObjectId, ref: "User", index: true },
    displayName: { type: String, trim: true },
    accessPermissions: { type: Schema.Types.Mixed, default: {} },
    maxSubUsers: {
      type: Number,
      min: 0,
      default: null,
      validate: {
        validator: (value: number | null | undefined) =>
          value == null || (Number.isInteger(value) && value <= 5000),
        message: "Maximum staff profiles must be a whole number from 0 to 5000",
      },
    },
    subUserCount: { type: Number, min: 0, default: 0 },
    tenantDatabaseName: { type: String, trim: true, unique: true, sparse: true },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    passwordHash: { type: String, required: true },
    isProtectedMasterAdmin: { type: Boolean, default: false, index: true },
    phone: { type: String, trim: true },
    // Date-only business field; keep it as YYYY-MM-DD to avoid timezone shifts.
    serviceStartDate: { type: String, trim: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    servicePaidThroughDate: { type: String, trim: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    timezone: { type: String, default: "Asia/Kolkata" },
    role: { type: String, enum: ["admin", "client"], default: "client" },
    active: { type: Boolean, default: true, index: true },
    aiSmartBotEnabled: { type: Boolean, default: false },
    aiSmartBotKnowledge: { type: String, default: "", maxlength: 12000 },
    aiSmartBotApiKeyEncrypted: { type: String, select: false },
    aiSmartBotVectorStoreId: { type: String, select: false },
    aiSmartBotVectorFileId: { type: String, select: false },
    aiSmartBotKnowledgeSyncedAt: { type: Date, select: false },
    permissions: {
      type: [String],
      default: [
        "dashboard",
        "live-chat",
        "contacts",
        "create-campaign",
        "campaigns-report",
        "add-template",
        "manage-templates",
        "flow-builder",
        "chatbot",
        "integration",
        "group",
        "catalogue",
        "wa-pay",
        "credits",
        "manage",
        "profile",
      ],
    },
    creditBalance: { type: Number, default: 0 },
    billingMode: {
      type: String,
      enum: ["unknown", "airavata_credits", "meta_direct"],
      default: "unknown",
      index: true,
    },
    billingModeSetAt: { type: Date, default: Date.now },
    billingModeSetBy: { type: String, trim: true },
    billingModeSetSource: {
      type: String,
      enum: ["system_default", "master_admin"],
      default: "system_default",
    },
    metaPhoneNumberId: { type: String, unique: true, sparse: true },
    // Embedded Signup — set when a business connects their WABA via Connect Facebook
    metaWabaConnected: { type: Boolean, default: false },
    metaWabaId: { type: String, unique: true, sparse: true },
    metaWabaAccessToken: { type: String }, // system-user token from Embedded Signup
    metaEmbeddedSignupCode: { type: String }, // fallback: raw code if APP_SECRET not set
    whatsappMessagingLimitTier: { type: String, trim: true },
    whatsappMessagingLimit: { type: Number },
    whatsappMessagingLimitFetchedAt: { type: Date },
    waOnboarding: {
      state: { type: String, enum: ["signup_complete", "registering", "subscribing", "connected", "action_required", "failed"] },
      pinEncrypted: { type: String },
      registeredAt: { type: Date },
      subscribedAt: { type: Date },
      lastError: {
        code: { type: Number },
        subcode: { type: Number },
        message: { type: String },
        at: { type: Date },
      },
      attempts: { type: Number, default: 0 },
      nextRetryAt: { type: Date },
      lastCheckedAt: { type: Date },
    },
    waStatus: { type: String },
    waQuality: { type: String },
    waTier: { type: String },
    waPlatformType: { type: String },
    waNameStatus: { type: String },
    waAccountStatus: { type: String },
  },
  { timestamps: true },
);
// Invalidate after successful user changes, including administrative edits.
// Clearing these small caches also handles updateMany without guessing IDs.
function invalidateUserCaches() {
  invalidatePerformanceCache("auth:");
  invalidatePerformanceCache("tenant:");
}
userSchema.post("save", invalidateUserCaches);
userSchema.post("updateOne", invalidateUserCaches);
userSchema.post("updateMany", invalidateUserCaches);
userSchema.post("findOneAndUpdate", invalidateUserCaches);
export type User = InferSchemaType<typeof userSchema>;
export const UserModel = model("User", userSchema);
