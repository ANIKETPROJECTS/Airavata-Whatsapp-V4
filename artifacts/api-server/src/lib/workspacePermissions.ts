export const WORKSPACE_PERMISSION_SECTIONS = [
  { id: "dashboard", label: "Dashboard", actions: ["read"] },
  { id: "live-chat", label: "Live Chat", actions: ["read", "edit", "send", "upload", "delete"] },
  { id: "contacts", label: "Contacts", actions: ["read", "edit", "delete", "upload", "export"] },
  { id: "create-campaign", label: "Create Campaign", actions: ["read", "create", "send", "upload"] },
  { id: "campaigns-report", label: "Campaign Reports", actions: ["read", "delete", "export"] },
  { id: "add-template", label: "Add Template", actions: ["read", "create", "send", "upload"] },
  { id: "manage-templates", label: "Manage Templates", actions: ["read", "delete"] },
  { id: "flow-builder", label: "Flow Builder", actions: ["read", "create", "edit", "delete", "publish", "send", "export"] },
  { id: "chatbot", label: "Chatbot", actions: ["read", "create", "edit", "delete", "publish", "upload", "export"] },
  { id: "integration", label: "Integration", actions: ["read", "create", "delete"] },
  { id: "group", label: "Contact Groups & Tags", actions: ["read", "create", "edit", "delete"] },
  { id: "catalogue", label: "Catalogue", actions: ["read", "create", "edit", "delete"] },
  { id: "wa-pay", label: "WhatsApp Pay", actions: ["read", "create", "edit"] },
  { id: "manage", label: "Manage Workspace", actions: ["read", "create", "edit", "delete"] },
  { id: "profile", label: "Profile", actions: ["read", "edit"] },
  { id: "credits", label: "Credits", actions: ["read"] },
  { id: "notifications", label: "Notifications", actions: ["read", "edit"] },
] as const;

export type WorkspaceSection = (typeof WORKSPACE_PERMISSION_SECTIONS)[number]["id"];
export type WorkspaceAction = (typeof WORKSPACE_PERMISSION_SECTIONS)[number]["actions"][number];
export type WorkspaceAccess = Partial<Record<WorkspaceSection, WorkspaceAction[]>>;

const ACTIONS_BY_SECTION = new Map<string, Set<string>>(
  WORKSPACE_PERMISSION_SECTIONS.map((section) => [section.id, new Set(section.actions)]),
);

export function normalizeWorkspaceAccess(value: unknown): WorkspaceAccess {
  // The dashboard is the landing page, so every staff profile receives it.
  const access: WorkspaceAccess = { dashboard: ["read"] };
  if (!value || typeof value !== "object" || Array.isArray(value)) return access;
  const input = value as Record<string, unknown>;
  for (const [section, supportedActions] of ACTIONS_BY_SECTION) {
    const rawActions = input[section];
    if (!Array.isArray(rawActions)) continue;
    const actions = [...new Set(rawActions.filter(
      (action): action is WorkspaceAction =>
        typeof action === "string" && supportedActions.has(action),
    ))];
    if (actions.length > 0 && supportedActions.has("read")) {
      actions.unshift("read");
      access[section as WorkspaceSection] = [...new Set(actions)];
      continue;
    }
    if (actions.length > 0) access[section as WorkspaceSection] = actions;
  }
  return access;
}

export function workspaceSectionsForAccess(access: WorkspaceAccess): string[] {
  return Object.entries(access)
    .filter(([, actions]) => Array.isArray(actions) && actions.length > 0)
    .map(([section]) => section);
}

export type RequiredAccess = { section: WorkspaceSection; action: WorkspaceAction };
export type RequiredWorkspaceAccess = RequiredAccess[] | { anyOf: RequiredAccess[] } | "owner-only" | null;

export function workspaceAccessAllows(
  access: WorkspaceAccess,
  ownerPermissions: string[],
  required: RequiredAccess[] | { anyOf: RequiredAccess[] },
): boolean {
  const ownerHasSection = (section: string) =>
    section === "dashboard" || section === "notifications" ||
    ownerPermissions.length === 0 || ownerPermissions.includes(section);
  const allowsAll = (requirements: RequiredAccess[]) => requirements.every(({ section, action }) =>
    ownerHasSection(section) && access[section]?.includes(action),
  );
  return Array.isArray(required)
    ? allowsAll(required)
    : required.anyOf.some((alternative) => allowsAll([alternative]));
}

function genericAction(method: string): WorkspaceAction {
  switch (method.toUpperCase()) {
    case "GET":
    case "HEAD":
      return "read";
    case "POST":
      return "create";
    case "PUT":
    case "PATCH":
      return "edit";
    case "DELETE":
      return "delete";
    default:
      return "edit";
  }
}

export function requiredWorkspaceAccess(
  pathname: string,
  method: string,
  body?: unknown,
): RequiredWorkspaceAccess {
  const path = pathname.split("?")[0]!.replace(/^\/api(?=\/|$)/, "") || "/";
  const query = pathname.includes("?") ? new URLSearchParams(pathname.slice(pathname.indexOf("?") + 1)) : null;
  const verb = method.toUpperCase();

  if (path === "/auth/me" || path === "/auth/logout" || path === "/user-profiles") {
    return path === "/user-profiles" ? "owner-only" : null;
  }
  if (path.startsWith("/user-profiles/")) return "owner-only";

  // Tenant webhooks are an Integration-section feature. Account connections
  // and credential operations remain owner-only below.
  if (path.startsWith("/webhooks")) {
    return [{ section: "integration", action: genericAction(verb) }];
  }

  // Staff must never be able to manage credentials that grant access outside
  // their permission tree, or perform account-level administration.
  if (
    path.startsWith("/apikeys") ||
    path.startsWith("/master-admin") ||
    path.startsWith("/admin") ||
    path.startsWith("/billing/add-credits") ||
    path.startsWith("/client-webhooks") ||
    path === "/whatsapp/onboard" ||
    path.startsWith("/integration/facebook/connect") ||
    path.startsWith("/integration/facebook/recovery") ||
    path.startsWith("/integration/facebook/restore")
  ) return "owner-only";

  if (path.startsWith("/conversations")) {
    if (path.endsWith("/profile")) {
      const required: RequiredAccess[] = [{ section: "live-chat", action: "edit" }];
      const payload = body && typeof body === "object" && !Array.isArray(body)
        ? body as Record<string, unknown>
        : {};
      if (["tags", "groupId", "groupIds"].some((field) => field in payload)) {
        required.push({ section: "group", action: "edit" });
      }
      return required;
    }
    if (path.endsWith("/messages") && verb === "GET") return [{ section: "live-chat", action: "read" }];
    if (path.includes("/messages")) return [{ section: "live-chat", action: "send" }];
    if (path.endsWith("/media")) {
      return [
        { section: "live-chat", action: "send" },
        { section: "live-chat", action: "upload" },
      ];
    }
    if (path.endsWith("/bulk-delete")) return [{ section: "live-chat", action: "delete" }];
    if (path.endsWith("/read")) return [{ section: "live-chat", action: "read" }];
    if (path.endsWith("/status")) return [{ section: "live-chat", action: "edit" }];
    return [{ section: "live-chat", action: genericAction(verb) }];
  }
  if (path.startsWith("/media/")) return [{ section: "live-chat", action: "read" }];

  if (verb === "GET" && /^\/contacts\/[^/]+\/campaigns(?:\/|$)/.test(path)) {
    return {
      anyOf: [
        { section: "contacts", action: "read" },
        { section: "campaigns-report", action: "read" },
        { section: "live-chat", action: "read" },
      ],
    };
  }
  if (path.startsWith("/contacts")) {
    if (
      verb === "GET" &&
      ((query?.has("groupId") ?? false) || (query?.has("tagId") ?? false))
    ) {
      return {
        anyOf: [
          { section: "contacts", action: "read" },
          { section: "group", action: "read" },
        ],
      };
    }
    const searchValue = query?.get("search")?.trim() ?? "";
    if (verb === "GET" && /^[\d+\s().-]{7,24}$/.test(searchValue)) {
      return {
        anyOf: [
          { section: "contacts", action: "read" },
          { section: "live-chat", action: "read" },
        ],
      };
    }
    if (path.endsWith("/import")) return [{ section: "contacts", action: "upload" }];
    if (path.endsWith("/export")) return [{ section: "contacts", action: "export" }];
    if (path.includes("/bulk-delete")) return [{ section: "contacts", action: "delete" }];
    if (path.includes("/bulk-group") || path.includes("/bulk-tag")) {
      return [
        { section: "contacts", action: "edit" },
        { section: "group", action: "edit" },
      ];
    }
    if (verb === "POST" && path === "/contacts") {
      return "owner-only";
    }
    if (verb === "PUT" || verb === "PATCH") {
      const payload = body && typeof body === "object" && !Array.isArray(body)
        ? body as Record<string, unknown>
        : {};
      const required: RequiredAccess[] = [{ section: "contacts", action: "edit" }];
      if (["tags", "groupId", "groupIds"].some((field) => field in payload)) {
        required.push({ section: "group", action: "edit" });
      }
      return required;
    }
    return [{ section: "contacts", action: genericAction(verb) }];
  }
  if (path.startsWith("/groups")) {
    const required: RequiredAccess[] = [{ section: "group", action: genericAction(verb) }];
    const contactIds = body && typeof body === "object" && !Array.isArray(body)
      ? (body as { contactIds?: unknown }).contactIds
      : undefined;
    if (verb === "POST" && Array.isArray(contactIds) && contactIds.length > 0) {
      required.push({ section: "contacts", action: "edit" });
    }
    return required;
  }
  if (path === "/manage/tags" || path.startsWith("/manage/tags/")) {
    return [{ section: "manage", action: genericAction(verb) }];
  }
  if (path.startsWith("/tags")) {
    return [{ section: "group", action: genericAction(verb) }];
  }
  if (path.startsWith("/audience-segments")) {
    if (path.endsWith("/preview")) return [{ section: "create-campaign", action: "read" }];
    return [{ section: "create-campaign", action: genericAction(verb) }];
  }
  if (path.startsWith("/campaigns")) {
    if (verb === "DELETE" && /^\/campaigns\/[^/]+$/.test(path)) {
      return [{ section: "campaigns-report", action: "delete" }];
    }
    if (path.endsWith("/header-media")) return [{ section: "create-campaign", action: "upload" }];
    if (path.endsWith("/enroll")) return [{ section: "create-campaign", action: "send" }];
    if (path.endsWith("/estimate") || path.endsWith("/preview")) return [{ section: "create-campaign", action: "read" }];
    if (path.includes("/export")) return [{ section: "campaigns-report", action: "export" }];
    if (verb === "GET") return [{ section: "campaigns-report", action: "read" }];
    if (verb === "POST" && path === "/campaigns") {
      const payload = body && typeof body === "object" && !Array.isArray(body)
        ? body as Record<string, unknown>
        : {};
      const required: RequiredAccess[] = [
        { section: "create-campaign", action: "create" },
        { section: "create-campaign", action: "send" },
      ];
      if (String(payload.type ?? "").toUpperCase() === "CSV") {
        required.push({ section: "create-campaign", action: "upload" });
      }
      return required;
    }
    return [{ section: "create-campaign", action: genericAction(verb) }];
  }
  if (path.startsWith("/templates")) {
    if (path.includes("/header-media")) return [{ section: "add-template", action: "upload" }];
    if (path.includes("/send-test") && path.endsWith("/status")) return [{ section: "add-template", action: "read" }];
    if (path.includes("/send-test")) return [{ section: "add-template", action: "send" }];
    if (path.endsWith("/sync")) return [{ section: "manage-templates", action: "read" }];
    if (verb === "POST" && path === "/templates") return [{ section: "add-template", action: "create" }];
    if (verb === "DELETE") return [{ section: "manage-templates", action: "delete" }];
    if (verb === "POST") return [{ section: "add-template", action: "create" }];
    return [{ section: "manage-templates", action: genericAction(verb) }];
  }
  if (/^\/integration\/whatsapp\/catalog(?:-|\/|s(?:\/|$)|$)/.test(path)) {
    return [{ section: "catalogue", action: genericAction(verb) }];
  }
  if (path === "/integration/facebook/status" && verb === "GET") {
    return [{ section: "integration", action: "read" }];
  }
  if (path.startsWith("/flows")) {
    if (path.endsWith("/publish") || path.endsWith("/unpublish")) return [{ section: "flow-builder", action: "publish" }];
    if (path.endsWith("/send")) return [{ section: "flow-builder", action: "send" }];
    if (path.endsWith("/sync")) return [{ section: "flow-builder", action: "edit" }];
    return [{ section: "flow-builder", action: genericAction(verb) }];
  }
  if (path.startsWith("/chatbot")) {
    if (path.includes("/restore")) return [{ section: "chatbot", action: "edit" }];
    const status = body && typeof body === "object" && !Array.isArray(body)
      ? String((body as { status?: unknown }).status ?? "").toUpperCase()
      : "";
    if (verb === "PUT" && /^\/chatbot\/flows\/[^/]+$/.test(path) && ["DRAFT", "PUBLISHED"].includes(status)) {
      return [{ section: "chatbot", action: "publish" }];
    }
    if (path.includes("/pricing/lookup") || path.includes("/responses") || path.includes("/history") || path.includes("/analytics") || path.includes("/logs") || path.includes("/executions/query")) {
      return [{ section: "chatbot", action: "read" }];
    }
    if (path.includes("/test-api")) return [{ section: "chatbot", action: "edit" }];
    return [{ section: "chatbot", action: genericAction(verb) }];
  }
  if (path.startsWith("/meta/") || path.startsWith("/integration/") || path.startsWith("/whatsapp/")) return "owner-only";
  if (path.startsWith("/catalog") || path.startsWith("/catalogue")) {
    if (path.includes("/import") || path.includes("/upload")) return [{ section: "catalogue", action: "upload" }];
    return [{ section: "catalogue", action: genericAction(verb) }];
  }
  if (path.startsWith("/wa-pay")) {
    if (path.endsWith("/refund")) return [{ section: "wa-pay", action: "edit" }];
    if (path.endsWith("/export")) return [{ section: "wa-pay", action: "export" }];
    if (path.endsWith("/verify") || path.endsWith("/status") || path.includes("/settings")) return [{ section: "wa-pay", action: "edit" }];
    return [{ section: "wa-pay", action: genericAction(verb) }];
  }
  if (path.startsWith("/profile")) return [{ section: "profile", action: genericAction(verb) }];
  if (path.startsWith("/notifications")) {
    return [{ section: "notifications", action: verb === "GET" ? "read" : "edit" }];
  }
  if (path.startsWith("/dashboard") || path.startsWith("/messages/stats") || path.startsWith("/meta-insights")) {
    return [{ section: "dashboard", action: "read" }];
  }
  if (path.startsWith("/billing") || path.startsWith("/messaging-usage")) {
    return [{ section: "credits", action: genericAction(verb) }];
  }
  if (
    path.startsWith("/agents") ||
    path.startsWith("/canned-messages") ||
    path.startsWith("/livechat-settings") ||
    path.startsWith("/phonenumbers") ||
    path.startsWith("/whatsapp-profile") ||
    path.startsWith("/attributes") ||
    path.startsWith("/service-pricing")
  ) {
    if (path.startsWith("/attributes")) return [{ section: "manage", action: genericAction(verb) }];
    if (path.startsWith("/canned-messages") && verb === "GET") return [{ section: "live-chat", action: "read" }];
    return [{ section: "manage", action: genericAction(verb) }];
  }
  return "owner-only";
}
