import { Request, Response, NextFunction } from "express";
import { verifyToken, type JwtPayload } from "../lib/jwt";
import { UserModel } from "../models/User";
import { runWithTenant } from "../lib/tenantDatabase";
import { cachedValue } from "../lib/performanceCache";
import {
  normalizeWorkspaceAccess,
  requiredWorkspaceAccess,
  type WorkspaceAccess,
} from "../lib/workspacePermissions";

export interface AuthRequest extends Request {
  user?: JwtPayload;
  authenticationVerified?: boolean;
  actor?: {
    id: string;
    name: string;
    email: string;
    isSubUser: boolean;
    access: WorkspaceAccess;
  };
}

export function authenticate(req: AuthRequest, res: Response, next: NextFunction): void {
  if (req.authenticationVerified) {
    next();
    return;
  }
  // Accept token from Authorization: Bearer header (primary) or cookie (fallback)
  let token: string | undefined;

  const authHeader = req.headers["authorization"];
  if (authHeader?.startsWith("Bearer ")) {
    token = authHeader.slice(7);
  } else {
    token = req.cookies?.["auth_token"] as string | undefined;
  }

  if (!token) {
    res.status(401).json({ error: "Not authenticated" });
    return;
  }

  try {
    req.user = verifyToken(token);
    if (req.user.kind === "master") {
      req.authenticationVerified = true;
      next();
      return;
    }
    const tenantUserId = req.user.userId;
    const subUserId = req.user.subUserId;
    Promise.all([
      cachedValue(`auth:${tenantUserId}`, 60_000, () =>
        UserModel.findById(tenantUserId).select("active permissions accountType businessName").lean().exec()),
      subUserId
        ? cachedValue(`sub-user:${tenantUserId}:${subUserId}`, 15_000, () =>
            UserModel.findOne({ _id: subUserId, parentUserId: tenantUserId, accountType: "sub_user" })
              .select("active displayName email accessPermissions")
              .lean()
              .exec())
        : Promise.resolve(null),
    ])
      .then(([user, subUser]) => {
        if (!user || user.active === false) {
          res.status(403).json({ error: "This account is inactive" });
          return;
        }
        if (subUserId && (!subUser || subUser.active === false)) {
          res.status(403).json({ error: "This staff profile is inactive or no longer available" });
          return;
        }
        const isSubUser = Boolean(subUserId);
        const access = isSubUser ? normalizeWorkspaceAccess(subUser?.accessPermissions) : {};
        if (isSubUser) {
          const routePath = req.originalUrl.split("?")[0] ?? "";
          let required = requiredWorkspaceAccess(routePath, req.method, req.body);
          if (
            routePath.replace(/^\/api(?=\/|$)/, "").startsWith("/templates/send-test") &&
            typeof (req.body as { contactId?: unknown } | undefined)?.contactId === "string"
          ) {
            required = [{ section: "live-chat", action: "send" }];
          }
          if (required === "owner-only") {
            res.status(403).json({ error: "Only the workspace owner can perform this action" });
            return;
          }
          if (required) {
            const ownerSections = user.permissions ?? [];
            const ownerHasSection = (section: string) =>
              section === "dashboard" || section === "notifications" ||
              ownerSections.length === 0 || ownerSections.includes(section);
            const allowed = required.every(({ section, action }) =>
              ownerHasSection(section) && access[section]?.includes(action),
            );
            if (!allowed) {
              res.status(403).json({ error: "Your profile does not have permission to perform this action" });
              return;
            }
          }
          req.actor = {
            id: String(subUser!._id),
            name: subUser!.displayName ?? subUser!.email,
            email: subUser!.email,
            isSubUser: true,
            access,
          };
        } else {
          req.actor = {
            id: tenantUserId,
            name: user.businessName ?? req.user!.email,
            email: req.user!.email,
            isSubUser: false,
            access: {},
          };
        }
        void runWithTenant(tenantUserId, () => {
          req.authenticationVerified = true;
          next();
        }).catch(() =>
          res.status(500).json({ error: "Unable to initialize tenant database" }),
        );
      })
      .catch(() => res.status(500).json({ error: "Unable to verify account status" }));
  } catch {
    res.status(401).json({ error: "Invalid or expired token" });
  }
}

export async function requireAdmin(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const user = await UserModel.findById(req.user!.userId).select("role").lean();
    if (user?.role !== "admin") {
      res.status(403).json({ error: "Admin access required" });
      return;
    }
    next();
  } catch {
    res.status(500).json({ error: "Unable to verify admin access" });
  }
}

export function requireMasterAdmin(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): void {
  if (req.user?.kind !== "master") {
    res.status(403).json({ error: "Master Admin access required" });
    return;
  }
  next();
}

export function requireActiveUser(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): void {
  UserModel.findById(req.user!.userId)
    .select("active")
    .lean()
    .then((user) => {
      if (!user || user.active === false) {
        res.status(403).json({ error: "This account is inactive" });
        return;
      }
      next();
    })
    .catch(() => res.status(500).json({ error: "Unable to verify account status" }));
}
