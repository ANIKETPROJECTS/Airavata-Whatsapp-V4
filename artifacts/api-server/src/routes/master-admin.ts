import { Router, type Response } from "express";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import { UserModel } from "../models/User";
import { CreditTransactionModel } from "../models/CreditTransaction";
import { CreditSettingModel } from "../models/CreditSetting";
import { WhatsAppCredentialModel } from "../models/WhatsAppCredential";
import { ensureTenantDatabase, runWithTenant } from "../lib/tenantDatabase";
import {
  deleteTenantDatabase,
  migrateAllExistingUsers,
  renameTenantDatabase,
} from "../lib/tenantMigration";
import { signToken } from "../lib/jwt";
import { invalidatePerformanceCache } from "../lib/performanceCache";
import { decryptToken, encryptToken } from "../lib/credentialCrypto";
import { createAiKnowledgeBase, deleteAiKnowledgeBase } from "../lib/aiKnowledgeBase";
import { authenticate, requireMasterAdmin, type AuthRequest } from "../middlewares/authenticate";
import { logger } from "../lib/logger";
import {
  getEcosystemWhatsAppCredentialIds,
  isProtectedMasterAdminUser,
} from "../lib/protectedMasterAdmin";
import { normalizeWorkspaceAccess } from "../lib/workspacePermissions";
import manualWhatsAppRouter from "./manual-client-onboarding";

const router = Router();
const MASTER_EMAIL = process.env.MASTER_ADMIN_EMAIL?.toLowerCase().trim();
const MASTER_PASSWORD = process.env.MASTER_ADMIN_PASSWORD;
const DEFAULT_PERMISSIONS = [
  "dashboard", "live-chat", "contacts", "create-campaign", "campaigns-report",
  "add-template", "manage-templates", "flow-builder", "chatbot", "integration",
  "group", "catalogue", "wa-pay", "credits", "manage", "profile",
];
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_PATTERN = /^\d{10}$/;
const SERVICE_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const BILLING_MODES = ["unknown", "airavata_credits", "meta_direct"] as const;
type BillingMode = (typeof BILLING_MODES)[number];

function isValidServiceStartDate(value: unknown): value is string {
  if (typeof value !== "string" || !SERVICE_DATE_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function todayInIndia(): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function validId(id: string): mongoose.Types.ObjectId | null {
  return mongoose.Types.ObjectId.isValid(id) ? new mongoose.Types.ObjectId(id) : null;
}

function webhookCallbackUrl(userId: string, onboardingType: string, connected: boolean): string | null {
  if (!connected) return null;
  const value = process.env.BASE_URL?.trim();
  if (!value) return null;
  try {
    const base = new URL(value);
    const isLocalHttp =
      base.protocol === "http:" &&
      ["localhost", "127.0.0.1"].includes(base.hostname);
    if ((base.protocol !== "https:" && !isLocalHttp) || base.username || base.password) {
      return null;
    }
    const path = onboardingType === "manual"
      ? `/api/webhook/${encodeURIComponent(userId)}`
      : "/api/webhook";
    return new URL(path, base.origin).toString();
  } catch {
    return null;
  }
}

function publicStaffProfile(profile: any) {
  return {
    id: String(profile._id),
    name: profile.displayName ?? "",
    email: profile.email,
    active: profile.active !== false,
    access: normalizeWorkspaceAccess(profile.accessPermissions),
  };
}

function publicUser(user: any, connection?: any, subUsers: any[] = []) {
  const protectedAccount = isProtectedMasterAdminUser(user);
  const ecosystemIds = protectedAccount ? getEcosystemWhatsAppCredentialIds() : null;
  const userId = String(user._id);
  const connected = protectedAccount || Boolean(connection) || Boolean(user.metaWabaConnected);
  const onboardingType = protectedAccount ? "ecosystem" : connection?.onboardingType ?? "embedded";
  return {
    id: userId,
    businessName: user.businessName,
    email: user.email,
    phone: user.phone ?? null,
    serviceStartDate: user.serviceStartDate ?? null,
    servicePaidThroughDate: user.servicePaidThroughDate ?? null,
    timezone: user.timezone ?? "Asia/Kolkata",
    role: user.role ?? "client",
    active: user.active !== false,
    aiSmartBotEnabled: user.aiSmartBotEnabled === true,
    aiSmartBotKnowledge: user.aiSmartBotKnowledge ?? "",
    aiSmartBotHasApiKey: Boolean(user.aiSmartBotApiKeyEncrypted),
    aiSmartBotKnowledgeReady: Boolean(user.aiSmartBotVectorStoreId),
    permissions: user.permissions ?? DEFAULT_PERMISSIONS,
    maxSubUsers: Number.isInteger(user.maxSubUsers) ? user.maxSubUsers : null,
    subUserCount: subUsers.length,
    subUsers: subUsers.map(publicStaffProfile),
    protectedAccount,
    creditBalance: user.creditBalance ?? 0,
    billingMode: user.billingMode ?? "unknown",
    billingModeSetAt: user.billingModeSetAt ?? null,
    billingModeSetBy: user.billingModeSetBy ?? null,
    billingModeSetSource: user.billingModeSetSource ?? "system_default",
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    connection: protectedAccount
      ? {
          connected: true,
          source: "ecosystem",
          wabaId: ecosystemIds?.wabaId,
          phoneNumberId: ecosystemIds?.phoneNumberId,
          webhookUrl: webhookCallbackUrl(userId, "ecosystem", true),
        }
      : connection
      ? {
          connected: true,
          wabaId: connection.wabaId,
          phoneNumberId: connection.phoneNumberId,
          displayPhone: connection.displayPhone ?? null,
          onboardingType,
          status: connection.status ?? "active",
          updatedAt: connection.updatedAt,
          webhookUrl: webhookCallbackUrl(userId, onboardingType, true),
        }
      : {
          connected: Boolean(user.metaWabaConnected),
          wabaId: user.metaWabaId ?? null,
          phoneNumberId: user.metaPhoneNumberId ?? null,
          webhookUrl: webhookCallbackUrl(userId, onboardingType, connected),
        },
  };
}

router.post("/master-admin/login", async (req, res) => {
  const { email, password } = (req.body ?? {}) as { email?: string; password?: string };
  if (!MASTER_EMAIL || !MASTER_PASSWORD) {
    res.status(503).json({ error: "Master Admin credentials are not configured" });
    return;
  }
  if (!email?.trim() || !password || email.toLowerCase().trim() !== MASTER_EMAIL ||
      !(await bcrypt.compare(password, await bcrypt.hash(MASTER_PASSWORD, 12)))) {
    res.status(401).json({ error: "Invalid Master Admin credentials" });
    return;
  }
  const token = signToken({ userId: "master-admin", email: MASTER_EMAIL, kind: "master" });
  res.json({ token, admin: { email: MASTER_EMAIL, name: "Master Admin" } });
});

router.use("/master-admin", authenticate, requireMasterAdmin);
router.use("/master-admin/users/:id/manual-whatsapp", manualWhatsAppRouter);

router.get("/master-admin/me", (_req, res) => {
  res.json({ admin: { email: MASTER_EMAIL ?? "", name: "Master Admin" } });
});

router.get("/master-admin/users", async (_req, res) => {
  try {
    const users = await UserModel.find({ accountType: { $ne: "sub_user" } })
      .select("+aiSmartBotApiKeyEncrypted +aiSmartBotVectorStoreId +aiSmartBotVectorFileId")
      .sort({ createdAt: -1 })
      .lean();
    const ids = users.map((user) => user._id);
    const [connections, staffProfiles] = await Promise.all([
      Promise.all(
        ids.map((id) =>
          runWithTenant(String(id), () => WhatsAppCredentialModel.findOne({ userId: id }).lean()),
        ),
      ),
      UserModel.find({ accountType: "sub_user", parentUserId: { $in: ids } })
        .select("_id parentUserId displayName email active accessPermissions")
        .sort({ createdAt: -1, _id: -1 })
        .lean(),
    ]);
    const byUser = new Map(
      connections.filter(Boolean).map((connection) => [String(connection!.userId), connection!]),
    );
    const staffByOwner = new Map<string, any[]>();
    for (const profile of staffProfiles) {
      const ownerId = String(profile.parentUserId);
      const ownerProfiles = staffByOwner.get(ownerId) ?? [];
      ownerProfiles.push(profile);
      staffByOwner.set(ownerId, ownerProfiles);
    }
    res.json({
      users: users.map((user) =>
        publicUser(user, byUser.get(String(user._id)), staffByOwner.get(String(user._id)) ?? []),
      ),
    });
  } catch {
    res.status(500).json({ error: "Unable to load users" });
  }
});

router.put("/master-admin/users/:id/sub-users/:subUserId", async (req: AuthRequest, res) => {
  try {
    const rawOwnerId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const rawSubUserId = Array.isArray(req.params.subUserId) ? req.params.subUserId[0] : req.params.subUserId;
    const ownerId = validId(rawOwnerId);
    const subUserId = validId(rawSubUserId);
    if (!ownerId || !subUserId) {
      res.status(400).json({ error: "Invalid user or staff profile ID" });
      return;
    }

    const owner = await UserModel.findOne({
      _id: ownerId,
      accountType: { $ne: "sub_user" },
    }).select("_id").lean();
    if (!owner) {
      res.status(404).json({ error: "Workspace user not found" });
      return;
    }
    const profile = await UserModel.findOne({
      _id: subUserId,
      parentUserId: ownerId,
      accountType: "sub_user",
    });
    if (!profile) {
      res.status(404).json({ error: "Staff profile not found for this workspace" });
      return;
    }

    const body = req.body as Record<string, unknown>;
    if (body.name !== undefined) {
      if (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 100) {
        res.status(400).json({ error: "Enter a staff name of 1 to 100 characters" });
        return;
      }
      profile.displayName = body.name.trim();
    }
    if (body.email !== undefined) {
      if (
        typeof body.email !== "string" ||
        body.email.trim().length > 254 ||
        !EMAIL_PATTERN.test(body.email.trim())
      ) {
        res.status(400).json({ error: "Enter a valid email address" });
        return;
      }
      const email = body.email.trim().toLowerCase();
      const collision = await UserModel.findOne({
        _id: { $ne: subUserId },
        $expr: {
          $eq: [
            { $toLower: { $trim: { input: "$email" } } },
            email,
          ],
        },
      }).select("_id").lean();
      if (collision) {
        res.status(409).json({ error: "An account with this email already exists" });
        return;
      }
      profile.email = email;
    }
    if (body.password !== undefined && body.password !== "") {
      if (typeof body.password !== "string" || body.password.length < 8 || body.password.length > 128) {
        res.status(400).json({ error: "Password must be between 8 and 128 characters" });
        return;
      }
      profile.passwordHash = await bcrypt.hash(body.password, 12);
    } else if (body.password !== undefined && typeof body.password !== "string") {
      res.status(400).json({ error: "Password must be text" });
      return;
    }
    if (body.active !== undefined) {
      if (typeof body.active !== "boolean") {
        res.status(400).json({ error: "Active status must be true or false" });
        return;
      }
      profile.active = body.active;
    }
    if (body.access !== undefined) {
      profile.accessPermissions = normalizeWorkspaceAccess(body.access);
    }

    await profile.save();
    invalidatePerformanceCache(`auth:${String(ownerId)}`);
    invalidatePerformanceCache(`sub-user:${String(ownerId)}:`);
    invalidatePerformanceCache(`sub-user:${String(ownerId)}:${String(subUserId)}`);
    res.json({ profile: publicStaffProfile(profile) });
  } catch (error) {
    if ((error as { code?: number }).code === 11000) {
      res.status(409).json({ error: "An account with this email already exists" });
      return;
    }
    res.status(500).json({ error: "Unable to update staff profile" });
  }
});

router.post("/master-admin/users", async (req: AuthRequest, res) => {
  try {
    const { businessName, email, password, phone, serviceStartDate, servicePaidThroughDate, role, permissions, active, billingMode, aiSmartBotEnabled, aiSmartBotKnowledge, maxSubUsers } = req.body as Record<string, any>;
    if (
      typeof businessName !== "string" ||
      businessName.trim().length < 2 ||
      businessName.trim().length > 100 ||
      typeof email !== "string" ||
      email.trim().length > 254 ||
      !EMAIL_PATTERN.test(email.trim()) ||
      typeof phone !== "string" ||
      !PHONE_PATTERN.test(phone) ||
      !isValidServiceStartDate(serviceStartDate) ||
      (servicePaidThroughDate !== undefined && servicePaidThroughDate !== "" && !isValidServiceStartDate(servicePaidThroughDate)) ||
      typeof password !== "string" ||
      password.length < 8 ||
      password.length > 128 ||
      (maxSubUsers !== undefined && maxSubUsers !== null &&
        (!Number.isInteger(maxSubUsers) || maxSubUsers < 0 || maxSubUsers > 5000))
    ) {
      res.status(400).json({ error: "Enter valid user details and a maximum staff profile count from 0 to 5000, or leave it unlimited" });
      return;
    }
    if (billingMode !== undefined && !BILLING_MODES.includes(billingMode as BillingMode)) {
      res.status(400).json({ error: "Billing mode must be unknown, airavata_credits, or meta_direct" });
      return;
    }
    if (aiSmartBotEnabled !== undefined && typeof aiSmartBotEnabled !== "boolean") {
      res.status(400).json({ error: "ATwassup Smart Bot must be enabled or disabled" });
      return;
    }
    if (aiSmartBotKnowledge !== undefined && (typeof aiSmartBotKnowledge !== "string" || aiSmartBotKnowledge.length > 12000)) {
      res.status(400).json({ error: "Business information must be 12,000 characters or fewer" });
      return;
    }
    if (aiSmartBotEnabled === true) {
      res.status(400).json({ error: "Save this user's AI API key before enabling ATwassup Smart Bot" });
      return;
    }
    const normalizedEmail = email.toLowerCase().trim();
    if (await UserModel.exists({ email: normalizedEmail })) {
      res.status(409).json({ error: "An account with this email already exists" });
      return;
    }
    const requestedBillingMode = (billingMode ?? "unknown") as BillingMode;
    const user = await UserModel.create({
      businessName: businessName.trim(),
      email: normalizedEmail,
      passwordHash: await bcrypt.hash(password, 12),
      phone: phone?.trim(),
      serviceStartDate,
      servicePaidThroughDate: servicePaidThroughDate || null,
      role: role === "admin" ? "admin" : "client",
      permissions: Array.isArray(permissions) ? permissions : DEFAULT_PERMISSIONS,
      active: active !== false,
      aiSmartBotEnabled: aiSmartBotEnabled === true,
      aiSmartBotKnowledge: typeof aiSmartBotKnowledge === "string" ? aiSmartBotKnowledge.trim() : "",
      billingMode: requestedBillingMode,
      maxSubUsers: maxSubUsers ?? null,
      subUserCount: 0,
      ...(billingMode !== undefined
        ? {
            billingModeSetAt: new Date(),
            billingModeSetBy: req.user!.userId,
            billingModeSetSource: "master_admin",
          }
        : {}),
      isProtectedMasterAdmin: normalizedEmail === "raneaniket23@gmail.com",
    });
    try {
      await ensureTenantDatabase(String(user._id));
    } catch (tenantError) {
      logger.error(
        { err: tenantError, userId: String(user._id), businessName: user.businessName },
        "Unable to initialize Master Admin-created tenant database",
      );
      await UserModel.deleteOne({ _id: user._id });
      res.status(503).json({ error: "Unable to initialize the user workspace" });
      return;
    }
    res.status(201).json({ user: publicUser(user) });
  } catch {
    res.status(500).json({ error: "Unable to create user" });
  }
});

router.put("/master-admin/users/:id", async (req: AuthRequest, res) => {
  try {
    const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const id = validId(rawId);
    if (!id) { res.status(400).json({ error: "Invalid user ID" }); return; }
    const existingUser = await UserModel.findOne({ _id: id, accountType: { $ne: "sub_user" } })
      .select("businessName phone email isProtectedMasterAdmin aiSmartBotEnabled aiSmartBotKnowledge +aiSmartBotApiKeyEncrypted +aiSmartBotVectorStoreId +aiSmartBotVectorFileId")
      .lean();
    if (!existingUser) { res.status(404).json({ error: "User not found" }); return; }
    const { businessName, email, phone, serviceStartDate, servicePaidThroughDate, timezone, role, permissions, active, password, billingMode, aiSmartBotEnabled, aiSmartBotKnowledge, aiSmartBotApiKey, clearAiSmartBotApiKey, maxSubUsers } = req.body as Record<string, any>;
    const update: Record<string, any> = {};
    if (maxSubUsers !== undefined) {
      if (maxSubUsers !== null &&
        (!Number.isInteger(maxSubUsers) || maxSubUsers < 0 || maxSubUsers > 5000)) {
        res.status(400).json({ error: "Maximum staff profiles must be a whole number from 0 to 5000, or unlimited" });
        return;
      }
      update.maxSubUsers = maxSubUsers;
    }
    if (aiSmartBotApiKey !== undefined && (typeof aiSmartBotApiKey !== "string" || aiSmartBotApiKey.length > 512)) {
      res.status(400).json({ error: "AI API key must be 512 characters or fewer" });
      return;
    }
    if (clearAiSmartBotApiKey !== undefined && typeof clearAiSmartBotApiKey !== "boolean") {
      res.status(400).json({ error: "AI API key removal flag must be true or false" });
      return;
    }
    if (clearAiSmartBotApiKey === true && aiSmartBotEnabled === true) {
      res.status(400).json({ error: "Disable ATwassup Smart Bot before removing its API key" });
      return;
    }
    const submittedAiKey = typeof aiSmartBotApiKey === "string" ? aiSmartBotApiKey.trim() : "";
    if (submittedAiKey && clearAiSmartBotApiKey === true) {
      res.status(400).json({ error: "Save a replacement key or remove the existing key, not both" });
      return;
    }
    if (submittedAiKey) update.aiSmartBotApiKeyEncrypted = encryptToken(submittedAiKey);
    if (clearAiSmartBotApiKey === true) {
      update.aiSmartBotApiKeyEncrypted = "";
      update.aiSmartBotEnabled = false;
    }
    if (typeof businessName === "string" && businessName.trim()) {
      if (businessName.trim().length < 2 || businessName.trim().length > 100) {
        res.status(400).json({ error: "Business name must be between 2 and 100 characters" });
        return;
      }
      update.businessName = businessName.trim();
    }
    if (typeof email === "string" && email.trim()) {
      if (email.trim().length > 254 || !EMAIL_PATTERN.test(email.trim())) {
        res.status(400).json({ error: "Enter a valid email address" });
        return;
      }
      update.email = email.toLowerCase().trim();
    }
    if (typeof phone === "string") {
      if (phone.trim() && !PHONE_PATTERN.test(phone.trim())) {
        res.status(400).json({ error: "Phone number must contain exactly 10 digits" });
        return;
      }
      update.phone = phone.trim();
    }
    if (serviceStartDate === null || serviceStartDate === "") {
      update.serviceStartDate = null;
    } else if (serviceStartDate !== undefined) {
      if (!isValidServiceStartDate(serviceStartDate)) {
        res.status(400).json({ error: "Service start date must be a valid date" });
        return;
      }
      update.serviceStartDate = serviceStartDate;
    }
    if (servicePaidThroughDate === null || servicePaidThroughDate === "") {
      update.servicePaidThroughDate = null;
    } else if (servicePaidThroughDate !== undefined) {
      if (!isValidServiceStartDate(servicePaidThroughDate)) {
        res.status(400).json({ error: "Paid-through date must be a valid date" });
        return;
      }
      update.servicePaidThroughDate = servicePaidThroughDate;
    }
    if (typeof timezone === "string" && timezone.trim()) update.timezone = timezone.trim();
    if (role === "admin" || role === "client") update.role = role;
    if (Array.isArray(permissions)) update.permissions = permissions;
    if (typeof active === "boolean") update.active = active;
    if (aiSmartBotEnabled !== undefined) {
      if (typeof aiSmartBotEnabled !== "boolean") {
        res.status(400).json({ error: "ATwassup Smart Bot must be enabled or disabled" });
        return;
      }
      update.aiSmartBotEnabled = aiSmartBotEnabled;
    }
    if (aiSmartBotKnowledge !== undefined) {
      if (typeof aiSmartBotKnowledge !== "string" || aiSmartBotKnowledge.length > 12000) {
        res.status(400).json({ error: "Business information must be 12,000 characters or fewer" });
        return;
      }
      update.aiSmartBotKnowledge = aiSmartBotKnowledge.trim();
    }
    if (billingMode !== undefined) {
      if (!BILLING_MODES.includes(billingMode as BillingMode)) {
        res.status(400).json({ error: "Billing mode must be unknown, airavata_credits, or meta_direct" });
        return;
      }
      update.billingMode = billingMode;
      update.billingModeSetAt = new Date();
      update.billingModeSetBy = req.user!.userId;
      update.billingModeSetSource = "master_admin";
    }
    if (typeof password === "string" && password) {
      if (password.length < 8 || password.length > 128) {
        res.status(400).json({ error: "Password must be between 8 and 128 characters" });
        return;
      }
      update.passwordHash = await bcrypt.hash(password, 12);
    }
    const willBeEnabled = update.aiSmartBotEnabled ?? (existingUser.aiSmartBotEnabled === true);
    const willHaveAiKey = clearAiSmartBotApiKey === true
      ? false
      : Boolean(submittedAiKey || existingUser.aiSmartBotApiKeyEncrypted);
    if (willBeEnabled && !willHaveAiKey) {
      res.status(400).json({ error: "Save this user's AI API key before enabling ATwassup Smart Bot" });
      return;
    }
    const nextKnowledge = String(update.aiSmartBotKnowledge ?? existingUser.aiSmartBotKnowledge ?? "").trim();
    if (willBeEnabled && !nextKnowledge) {
      res.status(400).json({ error: "Add business information before enabling ATwassup Smart Bot" });
      return;
    }
    const oldVectorStoreId = String(existingUser.aiSmartBotVectorStoreId ?? "");
    const oldVectorFileId = String(existingUser.aiSmartBotVectorFileId ?? "");
    const keyChanged = Boolean(submittedAiKey || clearAiSmartBotApiKey === true);
    const knowledgeChanged = update.aiSmartBotKnowledge !== undefined;
    let oldApiKey = "";
    let nextApiKey = submittedAiKey;
    const needsExistingKey = !submittedAiKey && clearAiSmartBotApiKey !== true &&
      Boolean(nextKnowledge) && (knowledgeChanged || !oldVectorStoreId);
    const needsOldKeyForCleanup = Boolean(oldVectorStoreId) && (keyChanged || !nextKnowledge);
    if ((needsExistingKey || needsOldKeyForCleanup) && existingUser.aiSmartBotApiKeyEncrypted) {
      try {
        oldApiKey = decryptToken(existingUser.aiSmartBotApiKeyEncrypted);
      } catch {
        if (needsExistingKey) {
          res.status(400).json({ error: "The saved AI key could not be read. Save the user's key again." });
          return;
        }
      }
    }
    if (!submittedAiKey && clearAiSmartBotApiKey !== true) nextApiKey = oldApiKey;

    let newKnowledgeBase: { vectorStoreId: string; fileId: string } | null = null;
    const shouldSyncKnowledge = Boolean(nextKnowledge && nextApiKey) &&
      (keyChanged || knowledgeChanged || !oldVectorStoreId);
    if (shouldSyncKnowledge) {
      try {
        newKnowledgeBase = await createAiKnowledgeBase(
          nextApiKey,
          nextKnowledge,
        );
      } catch {
        res.status(502).json({ error: "Could not index this user's business information. No changes were saved." });
        return;
      }
      update.aiSmartBotVectorStoreId = newKnowledgeBase.vectorStoreId;
      update.aiSmartBotVectorFileId = newKnowledgeBase.fileId;
      update.aiSmartBotKnowledgeSyncedAt = new Date();
    } else if (!nextKnowledge || clearAiSmartBotApiKey === true) {
      update.aiSmartBotVectorStoreId = "";
      update.aiSmartBotVectorFileId = "";
      update.aiSmartBotKnowledgeSyncedAt = null;
    }
    const willHaveKnowledgeBase = Boolean(newKnowledgeBase?.vectorStoreId || oldVectorStoreId);
    if (willBeEnabled && !willHaveKnowledgeBase) {
      res.status(400).json({ error: "Save a user's API key and business information to build its knowledge store before enabling Smart Bot" });
      return;
    }
    if (!Object.keys(update).length) { res.status(400).json({ error: "No valid changes provided" }); return; }
    if (isProtectedMasterAdminUser(existingUser)) {
      update.isProtectedMasterAdmin = true;
    }
    if (update.businessName && update.businessName !== existingUser.businessName) {
      await renameTenantDatabase(
        String(id),
        update.businessName,
        typeof existingUser.phone === "string" ? existingUser.phone : undefined,
      );
    }
    let user: any;
    try {
      if (maxSubUsers !== undefined) {
        const session = await mongoose.startSession();
        try {
          await session.withTransaction(async () => {
            const subUserCount = await UserModel.countDocuments({
              parentUserId: id,
              accountType: "sub_user",
            }).session(session);
            user = await UserModel.findOneAndUpdate(
              { _id: id, accountType: { $ne: "sub_user" } },
              { $set: { ...update, subUserCount } },
              { session, returnDocument: "after", runValidators: true },
            )
              .select("+aiSmartBotApiKeyEncrypted +aiSmartBotVectorStoreId +aiSmartBotVectorFileId")
              .lean();
          });
        } finally {
          await session.endSession();
        }
      } else {
        user = await UserModel.findOneAndUpdate(
          { _id: id, accountType: { $ne: "sub_user" } },
          { $set: update },
          { returnDocument: "after", runValidators: true },
        )
          .select("+aiSmartBotApiKeyEncrypted +aiSmartBotVectorStoreId +aiSmartBotVectorFileId")
          .lean();
      }
    } catch (error) {
      if (newKnowledgeBase) {
        await deleteAiKnowledgeBase(nextApiKey, newKnowledgeBase.vectorStoreId, newKnowledgeBase.fileId);
      }
      throw error;
    }
    if (!user) {
      if (newKnowledgeBase) {
        await deleteAiKnowledgeBase(nextApiKey, newKnowledgeBase.vectorStoreId, newKnowledgeBase.fileId);
      }
      res.status(404).json({ error: "User not found" });
      return;
    }
    if (oldVectorStoreId && oldVectorStoreId !== String(user?.aiSmartBotVectorStoreId ?? "")) {
      if (oldApiKey) {
        try {
          await deleteAiKnowledgeBase(oldApiKey, oldVectorStoreId, oldVectorFileId);
        } catch {
          logger.warn({ userId: String(id) }, "Could not remove replaced ATwassup Smart Bot knowledge store");
        }
      }
    }
    const connection = await runWithTenant(String(id), () =>
      WhatsAppCredentialModel.findOne({ userId: id }).lean(),
    );
    res.json({ user: publicUser(user, connection) });
  } catch (err: any) {
    res.status(err?.code === 11000 ? 409 : 500).json({ error: err?.code === 11000 ? "Email already exists" : "Unable to update user" });
  }
});

router.get("/master-admin/notifications", async (_req, res) => {
  try {
    const today = todayInIndia();
    const users = await UserModel.find({
      isProtectedMasterAdmin: { $ne: true },
      accountType: { $ne: "sub_user" },
    })
      .select("_id businessName email servicePaidThroughDate active")
      .sort({ servicePaidThroughDate: 1, businessName: 1 })
      .lean();

    const notifications = users.flatMap((user) => {
      const paidThrough = user.servicePaidThroughDate;
      if (paidThrough && paidThrough >= today) return [];
      const missing = !paidThrough;
      return [{
        id: `service-payment:${String(user._id)}:${paidThrough ?? "missing"}`,
        userId: String(user._id),
        businessName: user.businessName,
        email: user.email,
        severity: missing ? "WARNING" : "ERROR",
        title: missing ? "Payment date not recorded" : "Service payment expired",
        message: missing
          ? `${user.businessName} does not have a paid-through date recorded.`
          : `${user.businessName} was paid only through ${paidThrough}. Update the account after payment is received.`,
        paidThroughDate: paidThrough ?? null,
        active: user.active !== false,
      }];
    });

    res.json({ notifications, unreadCount: notifications.length, today });
  } catch (error) {
    _req.log?.error?.(error, "Unable to load Master Admin notifications");
    res.status(500).json({ error: "Unable to load Master Admin notifications" });
  }
});

router.delete("/master-admin/users/:id", async (req, res) => {
  const id = validId(req.params.id);
  if (!id) { res.status(400).json({ error: "Invalid user ID" }); return; }
  const user = await UserModel.findOne({ _id: id, accountType: { $ne: "sub_user" } })
    .select("+aiSmartBotApiKeyEncrypted +aiSmartBotVectorStoreId +aiSmartBotVectorFileId")
    .lean();
  if (!user) { res.status(404).json({ error: "User not found" }); return; }
  if (isProtectedMasterAdminUser(user)) {
    res.status(403).json({ error: "This protected Master Admin account cannot be deleted" });
    return;
  }
  try {
    await deleteTenantDatabase(String(id));
  } catch {
    res.status(503).json({ error: "Unable to remove the user's workspace database" });
    return;
  }
  if (user.aiSmartBotVectorStoreId) {
    try {
      if (!user.aiSmartBotApiKeyEncrypted) throw new Error("Tenant AI key is missing");
      await deleteAiKnowledgeBase(
        decryptToken(user.aiSmartBotApiKeyEncrypted),
        user.aiSmartBotVectorStoreId,
        user.aiSmartBotVectorFileId ?? undefined,
      );
    } catch {
      res.status(503).json({ error: "The workspace was removed, but its OpenAI knowledge store could not be deleted. Retry account deletion to finish cleanup." });
      return;
    }
  }
  await UserModel.deleteOne({ _id: id });
  res.json({ ok: true });
});

router.post("/master-admin/tenants/migrate", async (_req, res) => {
  try {
    const report = await migrateAllExistingUsers();
    res.json(report);
  } catch {
    res.status(500).json({ error: "Unable to migrate existing user workspaces" });
  }
});

router.post("/master-admin/users/:id/credits", async (req, res) => {
  const id = validId(req.params.id);
  const amount = Number(req.body?.amount);
  if (!id || !Number.isInteger(amount) || amount < 1 || amount > 100000) {
    res.status(400).json({ error: "A whole-number credit amount from 1 to 100,000 is required" });
    return;
  }
  const user = await UserModel.findOneAndUpdate(
    { _id: id, accountType: { $ne: "sub_user" } },
    { $inc: { creditBalance: amount } },
    { returnDocument: "after" },
  ).lean();
  if (!user) { res.status(404).json({ error: "User not found" }); return; }
  await CreditTransactionModel.create({ userId: id, type: "PURCHASE", amount, balanceAfter: user.creditBalance ?? 0, description: req.body?.description || "Master Admin credit top-up" });
  res.json({ balance: user.creditBalance ?? 0 });
});

router.post("/master-admin/users/:id/credits/adjust", async (req, res) => {
  const id = validId(req.params.id);
  const amount = Number(req.body?.amount);
  const direction = req.body?.direction === "deduct" ? "deduct" : "add";
  const description = typeof req.body?.description === "string" ? req.body.description.trim() : "";
  if (!id || !Number.isInteger(amount) || amount < 1 || amount > 100000 || !description || description.length > 500) {
    res.status(400).json({ error: "Enter a whole-number amount from 1 to 100,000 and a reason up to 500 characters" });
    return;
  }

  const query: Record<string, unknown> = { _id: id, accountType: { $ne: "sub_user" } };
  if (direction === "deduct") query.creditBalance = { $gte: amount };
  const user = await UserModel.findOneAndUpdate(
    query,
    { $inc: { creditBalance: direction === "add" ? amount : -amount } },
    { returnDocument: "after" },
  ).lean();
  if (!user) {
    res.status(direction === "deduct" ? 409 : 404).json({
      error: direction === "deduct" ? "The user does not have enough credits for this deduction" : "User not found",
    });
    return;
  }
  await CreditTransactionModel.create({
    userId: id,
    type: direction === "add" ? "PURCHASE" : "ADJUSTMENT",
    amount,
    balanceAfter: user.creditBalance ?? 0,
    description,
  });
  res.json({ balance: user.creditBalance ?? 0, direction, amount });
});

router.get("/master-admin/credit-transactions", async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(10, Number(req.query.limit) || 25));
  const filter: Record<string, any> = {};
  if (typeof req.query.userId === "string" && validId(req.query.userId)) filter.userId = validId(req.query.userId);
  if (req.query.type === "PURCHASE" || req.query.type === "DEDUCTION" || req.query.type === "ADJUSTMENT" || req.query.type === "REFUND") {
    filter.type = req.query.type;
  }
  if (typeof req.query.from === "string" || typeof req.query.to === "string") {
    filter.createdAt = {};
    if (typeof req.query.from === "string") filter.createdAt.$gte = new Date(req.query.from);
    if (typeof req.query.to === "string") filter.createdAt.$lte = new Date(req.query.to);
  }
  const [transactions, total] = await Promise.all([
    CreditTransactionModel.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    CreditTransactionModel.countDocuments(filter),
  ]);
  const userIds = [...new Set(transactions.map((transaction) => String(transaction.userId)))];
  const users = await UserModel.find({ _id: { $in: userIds } }).select("businessName email").lean();
  const byId = new Map(users.map((user) => [String(user._id), user]));
  res.json({
    transactions: transactions.map((transaction) => ({
      id: String(transaction._id),
      userId: String(transaction.userId),
      user: byId.get(String(transaction.userId)) ?? null,
      type: transaction.type,
      amount: transaction.amount,
      balanceAfter: transaction.balanceAfter,
      description: transaction.description ?? "",
      createdAt: transaction.createdAt,
    })),
    page,
    limit,
    total,
    totalPages: Math.ceil(total / limit),
  });
});

router.get("/master-admin/users/:id/report", async (req, res) => {
  const id = validId(req.params.id);
  if (!id) { res.status(400).json({ error: "Invalid user ID" }); return; }
  const now = new Date();
  const ranges = {
    day: new Date(now.getTime() - 24 * 60 * 60 * 1000),
    week: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
    month: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000),
  };
  const rows = await CreditTransactionModel.aggregate([
    { $match: { userId: id } },
    { $group: {
      _id: null,
      totalTransactions: { $sum: 1 },
      totalPurchased: { $sum: { $cond: [{ $eq: ["$type", "PURCHASE"] }, "$amount", 0] } },
      totalUsed: { $sum: { $cond: [{ $eq: ["$type", "DEDUCTION"] }, "$amount", 0] } },
      dayUsed: { $sum: { $cond: [{ $and: [{ $eq: ["$type", "DEDUCTION"] }, { $gte: ["$createdAt", ranges.day] }] }, "$amount", 0] } },
      weekUsed: { $sum: { $cond: [{ $and: [{ $eq: ["$type", "DEDUCTION"] }, { $gte: ["$createdAt", ranges.week] }] }, "$amount", 0] } },
      monthUsed: { $sum: { $cond: [{ $and: [{ $eq: ["$type", "DEDUCTION"] }, { $gte: ["$createdAt", ranges.month] }] }, "$amount", 0] } },
    } },
  ]);
  const transactions = await CreditTransactionModel.find({ userId: id })
    .sort({ createdAt: -1 })
    .limit(50)
    .select("type amount balanceAfter description createdAt")
    .lean();
  const user = await UserModel.findOne({ _id: id, accountType: { $ne: "sub_user" } })
    .select("businessName email createdAt serviceStartDate servicePaidThroughDate creditBalance active role metaWabaConnected isProtectedMasterAdmin")
    .lean();
  if (!user) { res.status(404).json({ error: "User not found" }); return; }
  const protectedAccount = isProtectedMasterAdminUser(user);
  res.json({
    user: {
      ...user,
      metaWabaConnected: user.metaWabaConnected || protectedAccount,
      isProtectedMasterAdmin: protectedAccount,
    },
    usage: rows[0] ?? { totalTransactions: 0, totalPurchased: 0, totalUsed: 0, dayUsed: 0, weekUsed: 0, monthUsed: 0 },
    transactions: transactions.map((transaction) => ({
      id: String(transaction._id),
      type: transaction.type,
      amount: transaction.amount,
      balanceAfter: transaction.balanceAfter,
      description: transaction.description ?? "",
      createdAt: transaction.createdAt,
    })),
  });
});

router.get("/master-admin/analytics", async (req, res) => {
  const rangeDays = Math.min(365, Math.max(7, Number(req.query.range) || 30));
  const since = new Date(Date.now() - rangeDays * 24 * 60 * 60 * 1000);
  const [users, activeUsers, connectedUsers, credits, recentTransactions, dailyActivity, typeBreakdown, topUserUsage] = await Promise.all([
    UserModel.countDocuments({ accountType: { $ne: "sub_user" } }),
    UserModel.countDocuments({ active: { $ne: false }, accountType: { $ne: "sub_user" } }),
    UserModel.countDocuments({
      accountType: { $ne: "sub_user" },
      $or: [
        { metaWabaConnected: true },
        { isProtectedMasterAdmin: true },
        { email: "raneaniket23@gmail.com" },
      ],
    }),
    CreditTransactionModel.aggregate([
      { $group: {
        _id: null,
        purchased: { $sum: { $cond: [{ $eq: ["$type", "PURCHASE"] }, "$amount", 0] } },
        used: { $sum: { $cond: [{ $eq: ["$type", "DEDUCTION"] }, "$amount", 0] } },
        transactions: { $sum: 1 },
      } },
    ]),
    CreditTransactionModel.find().sort({ createdAt: -1 }).limit(8).select("userId type amount balanceAfter description createdAt").lean(),
    CreditTransactionModel.aggregate([
      { $match: { createdAt: { $gte: since } } },
      { $group: {
        _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
        purchased: { $sum: { $cond: [{ $eq: ["$type", "PURCHASE"] }, "$amount", 0] } },
        used: { $sum: { $cond: [{ $eq: ["$type", "DEDUCTION"] }, "$amount", 0] } },
        adjustments: { $sum: { $cond: [{ $eq: ["$type", "ADJUSTMENT"] }, "$amount", 0] } },
        transactions: { $sum: 1 },
      } },
      { $sort: { _id: 1 } },
    ]),
    CreditTransactionModel.aggregate([
      { $match: { createdAt: { $gte: since } } },
      { $group: { _id: "$type", amount: { $sum: "$amount" }, transactions: { $sum: 1 } } },
      { $sort: { amount: -1 } },
    ]),
    CreditTransactionModel.aggregate([
      { $match: { createdAt: { $gte: since } } },
      { $group: { _id: "$userId", used: { $sum: { $cond: [{ $eq: ["$type", "DEDUCTION"] }, "$amount", 0] } }, purchased: { $sum: { $cond: [{ $eq: ["$type", "PURCHASE"] }, "$amount", 0] } }, transactions: { $sum: 1 } } },
      { $sort: { used: -1, transactions: -1 } },
      { $limit: 10 },
    ]),
  ]);
  const recentUserIds = [...new Set(recentTransactions.map((transaction) => String(transaction.userId)))];
  const recentUsers = await UserModel.find({ _id: { $in: recentUserIds } }).select("businessName").lean();
  const recentById = new Map(recentUsers.map((user) => [String(user._id), user.businessName]));
  const topUserIds = topUserUsage.map((item) => item._id);
  const topUsers = await UserModel.find({ _id: { $in: topUserIds } }).select("businessName email").lean();
  const topById = new Map(topUsers.map((user) => [String(user._id), user]));
  res.json({
    users,
    activeUsers,
    inactiveUsers: users - activeUsers,
    connectedUsers,
    unconnectedUsers: users - connectedUsers,
    rangeDays,
    credits: credits[0] ?? { purchased: 0, used: 0, transactions: 0 },
    dailyActivity: dailyActivity.map((item) => ({ date: item._id, purchased: item.purchased, used: item.used, adjustments: item.adjustments, transactions: item.transactions })),
    typeBreakdown: typeBreakdown.map((item) => ({ type: item._id, amount: item.amount, transactions: item.transactions })),
    topUsers: topUserUsage.map((item) => ({ user: topById.get(String(item._id))?.businessName ?? "Unknown user", email: topById.get(String(item._id))?.email ?? "", used: item.used, purchased: item.purchased, transactions: item.transactions })),
    recentTransactions: recentTransactions.map((transaction) => ({
      id: String(transaction._id),
      user: recentById.get(String(transaction.userId)) ?? "Unknown user",
      type: transaction.type,
      amount: transaction.amount,
      balanceAfter: transaction.balanceAfter,
      description: transaction.description ?? "",
      createdAt: transaction.createdAt,
    })),
  });
});

router.get("/master-admin/credit-setting", async (_req, res) => {
  const setting = await CreditSettingModel.findOne({ key: "messageRates" })
    .select("authenticationRate utilityRate marketingRate updatedAt")
    .lean();
  res.json({
    authenticationRate: setting?.authenticationRate ?? 1,
    utilityRate: setting?.utilityRate ?? 1,
    marketingRate: setting?.marketingRate ?? 1,
    updatedAt: setting?.updatedAt,
  });
});

router.put("/master-admin/credit-setting", async (req, res) => {
  const { authenticationRate, utilityRate, marketingRate } = req.body as Record<string, unknown>;
  const rates = { authenticationRate, utilityRate, marketingRate };
  if (Object.values(rates).some((value) => !Number.isInteger(value) || Number(value) < 1 || Number(value) > 1000)) {
    res.status(400).json({ error: "All message rates must be whole numbers from 1 to 1,000" });
    return;
  }
  const setting = await CreditSettingModel.findOneAndUpdate(
    { key: "messageRates" },
    { $set: rates },
    { upsert: true, returnDocument: "after", setDefaultsOnInsert: true },
  ).lean();
  res.json({
    authenticationRate: setting!.authenticationRate,
    utilityRate: setting!.utilityRate,
    marketingRate: setting!.marketingRate,
    updatedAt: setting!.updatedAt,
  });
});

router.post("/master-admin/users/:id/disconnect", async (req, res) => {
  const id = validId(req.params.id);
  if (!id) { res.status(400).json({ error: "Invalid user ID" }); return; }
  const user = await UserModel.findOne({ _id: id, accountType: { $ne: "sub_user" } })
    .select("email isProtectedMasterAdmin").lean();
  if (!user) { res.status(404).json({ error: "User not found" }); return; }
  if (isProtectedMasterAdminUser(user)) {
    res.status(409).json({ error: "This protected Master Admin account uses ecosystem WhatsApp credentials" });
    return;
  }
  await runWithTenant(String(id), () =>
    WhatsAppCredentialModel.deleteOne({ userId: id }),
  );
  await UserModel.findOneAndUpdate(
    { _id: id, accountType: { $ne: "sub_user" } },
    { $set: { metaWabaConnected: false }, $unset: { metaWabaId: 1, metaPhoneNumberId: 1, metaWabaAccessToken: 1 } },
  );
  res.json({ ok: true });
});

export default router;