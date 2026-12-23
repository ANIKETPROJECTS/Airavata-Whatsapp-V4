import { Router } from "express";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import { UserModel } from "../models/User";
import { invalidatePerformanceCache } from "../lib/performanceCache";
import { normalizeWorkspaceAccess } from "../lib/workspacePermissions";
import { authenticate, type AuthRequest } from "../middlewares/authenticate";

const router = Router();
const PASSWORD_HASH_ROUNDS = 12;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_NORMALIZED_EXPRESSION = (email: string) => ({
  $expr: {
    $eq: [
      { $toLower: { $trim: { input: "$email" } } },
      email,
    ],
  },
});

type ProfileBody = {
  name?: unknown;
  email?: unknown;
  password?: unknown;
  active?: unknown;
  access?: unknown;
};

function publicProfile(profile: {
  _id: unknown;
  displayName?: string | null;
  email: string;
  active?: boolean;
  accessPermissions?: unknown;
  createdAt?: Date | null;
  updatedAt?: Date | null;
}) {
  return {
    id: String(profile._id),
    name: profile.displayName ?? "",
    email: profile.email,
    active: profile.active !== false,
    access: normalizeWorkspaceAccess(profile.accessPermissions),
    createdAt: profile.createdAt ?? null,
    updatedAt: profile.updatedAt ?? null,
  };
}

function invalidateProfileSessions(ownerId: string, profileId?: string) {
  invalidatePerformanceCache(`auth:${ownerId}`);
  invalidatePerformanceCache(`sub-user:${ownerId}:`);
  if (profileId) invalidatePerformanceCache(`sub-user:${ownerId}:${profileId}`);
}

function emailFromBody(body: ProfileBody): string | null {
  if (typeof body.email !== "string") return null;
  const email = body.email.trim().toLowerCase();
  return EMAIL_PATTERN.test(email) ? email : null;
}

router.use("/user-profiles", authenticate, (req: AuthRequest, res, next) => {
  if (req.user?.kind !== "user" || req.user.subUserId) {
    res.status(403).json({ error: "Only the workspace owner can manage staff profiles" });
    return;
  }
  next();
});

router.get("/user-profiles", async (req: AuthRequest, res) => {
  try {
    const owner = await UserModel.findOne({
      _id: req.user!.userId,
      accountType: { $ne: "sub_user" },
    }).select("active maxSubUsers").lean();
    if (!owner || owner.active === false) {
      res.status(403).json({ error: "This workspace is inactive" });
      return;
    }
    const profiles = await UserModel.find({
      parentUserId: owner._id,
      accountType: "sub_user",
    })
      .select("_id displayName email active accessPermissions createdAt updatedAt")
      .sort({ createdAt: -1, _id: -1 })
      .lean();
    res.json({
      profiles: profiles.map(publicProfile),
      maxProfiles: owner.maxSubUsers ?? null,
    });
  } catch {
    res.status(500).json({ error: "Unable to load staff profiles" });
  }
});

router.post("/user-profiles", async (req: AuthRequest, res) => {
  try {
    const body = req.body as ProfileBody;
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const email = emailFromBody(body);
    const password = typeof body.password === "string" ? body.password : "";
    if (!name || name.length > 100 || !email || !password) {
      res.status(400).json({ error: "Enter a name, valid email address, and password" });
      return;
    }
    if (password.length < 8) {
      res.status(400).json({ error: "Password must be at least 8 characters" });
      return;
    }
    const normalizedEmailMatch = EMAIL_NORMALIZED_EXPRESSION(email);
    if (await UserModel.findOne({ email }).select("_id").lean()) {
      res.status(409).json({ error: "An account with this email already exists" });
      return;
    }
    // Also prevent collisions with legacy mixed-case addresses that predate
    // normalized email storage.
    if (await UserModel.findOne(normalizedEmailMatch).select("_id").lean()) {
      res.status(409).json({ error: "An account with this email already exists" });
      return;
    }
    const ownerId = new mongoose.Types.ObjectId(req.user!.userId);
    const passwordHash = await bcrypt.hash(password, PASSWORD_HASH_ROUNDS);
    const session = await mongoose.startSession();
    let profile: any = null;
    let ownerUnavailable = false;
    let limitReached = false;
    try {
      await session.withTransaction(async () => {
        profile = null;
        ownerUnavailable = false;
        limitReached = false;
        const owner = await UserModel.findOne({
          _id: ownerId,
          accountType: { $ne: "sub_user" },
        })
          .select("businessName active maxSubUsers")
          .session(session)
          .lean();
        if (!owner || owner.active === false) {
          ownerUnavailable = true;
          return;
        }
        const currentCount = await UserModel.countDocuments({
          parentUserId: owner._id,
          accountType: "sub_user",
        }).session(session);
        if (owner.maxSubUsers != null && currentCount >= owner.maxSubUsers) {
          limitReached = true;
          return;
        }
        const [created] = await UserModel.create([{
          accountType: "sub_user",
          parentUserId: owner._id,
          businessName: owner.businessName,
          displayName: name,
          email,
          passwordHash,
          role: "client",
          active: true,
          permissions: [],
          accessPermissions: normalizeWorkspaceAccess(body.access),
        }], { session });
        await UserModel.updateOne(
          { _id: owner._id },
          { $set: { subUserCount: currentCount + 1 } },
          { session },
        );
        profile = created;
      });
    } finally {
      await session.endSession();
    }
    if (ownerUnavailable) {
      res.status(403).json({ error: "This workspace is inactive" });
      return;
    }
    if (limitReached) {
      res.status(409).json({ error: "This workspace has reached its staff profile limit. Contact your administrator to increase it or remove a profile." });
      return;
    }
    if (!profile) {
      res.status(500).json({ error: "Unable to create staff profile" });
      return;
    }
    invalidateProfileSessions(req.user!.userId, String(profile._id));
    res.status(201).json({ profile: publicProfile(profile.toObject()) });
  } catch (error) {
    if ((error as { code?: number }).code === 11000) {
      res.status(409).json({ error: "An account with this email already exists" });
      return;
    }
    res.status(500).json({ error: "Unable to create staff profile" });
  }
});

router.put("/user-profiles/:id", async (req: AuthRequest, res) => {
  try {
    const ownerId = req.user!.userId;
    const profileId = req.params.id;
    if (!mongoose.isValidObjectId(profileId)) {
      res.status(400).json({ error: "Invalid staff profile" });
      return;
    }
    const profile = await UserModel.findOne({
      _id: profileId,
      parentUserId: new mongoose.Types.ObjectId(ownerId),
      accountType: "sub_user",
    });
    if (!profile) {
      res.status(404).json({ error: "Staff profile not found" });
      return;
    }

    const body = req.body as ProfileBody;
    if (body.name !== undefined) {
      if (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 100) {
        res.status(400).json({ error: "Enter a name of 1 to 100 characters" });
        return;
      }
      profile.displayName = body.name.trim();
    }
    if (body.email !== undefined) {
      const email = emailFromBody(body);
      if (!email) {
        res.status(400).json({ error: "Enter a valid email address" });
        return;
      }
      const collision = await UserModel.findOne({
        ...EMAIL_NORMALIZED_EXPRESSION(email),
        _id: { $ne: profile._id },
      }).select("_id").lean();
      if (collision) {
        res.status(409).json({ error: "An account with this email already exists" });
        return;
      }
      profile.email = email;
    }
    if (body.password !== undefined && body.password !== "") {
      if (typeof body.password !== "string" || body.password.length < 8) {
        res.status(400).json({ error: "Password must be at least 8 characters" });
        return;
      }
      profile.passwordHash = await bcrypt.hash(body.password, PASSWORD_HASH_ROUNDS);
    }
    if (body.active !== undefined) {
      if (typeof body.active !== "boolean") {
        res.status(400).json({ error: "active must be true or false" });
        return;
      }
      profile.active = body.active;
    }
    if (body.access !== undefined) {
      profile.accessPermissions = normalizeWorkspaceAccess(body.access);
    }
    await profile.save();
    invalidateProfileSessions(ownerId, String(profile._id));
    res.json({ profile: publicProfile(profile.toObject()) });
  } catch (error) {
    if ((error as { code?: number }).code === 11000) {
      res.status(409).json({ error: "An account with this email already exists" });
      return;
    }
    res.status(500).json({ error: "Unable to update staff profile" });
  }
});

router.delete("/user-profiles/:id", async (req: AuthRequest, res) => {
  try {
    const ownerId = req.user!.userId;
    const ownerObjectId = new mongoose.Types.ObjectId(ownerId);
    const profileId = req.params.id;
    if (!mongoose.isValidObjectId(profileId)) {
      res.status(400).json({ error: "Invalid staff profile" });
      return;
    }
    const deleteResult: { deleted: { _id: unknown } | null } = { deleted: null };
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        deleteResult.deleted = await UserModel.findOneAndDelete({
          _id: profileId,
          parentUserId: ownerObjectId,
          accountType: "sub_user",
        })
          .select("_id")
          .session(session)
          .lean();
        if (!deleteResult.deleted) return;
        const currentCount = await UserModel.countDocuments({
          parentUserId: ownerObjectId,
          accountType: "sub_user",
        }).session(session);
        await UserModel.updateOne(
          { _id: ownerObjectId },
          { $set: { subUserCount: currentCount } },
          { session },
        );
      });
    } finally {
      await session.endSession();
    }
    if (!deleteResult.deleted) {
      res.status(404).json({ error: "Staff profile not found" });
      return;
    }
    invalidateProfileSessions(ownerId, String(deleteResult.deleted._id));
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: "Unable to remove staff profile" });
  }
});

export default router;
