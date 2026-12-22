import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeWorkspaceAccess,
  requiredWorkspaceAccess,
  workspaceAccessAllows,
  type RequiredAccess,
} from "./workspacePermissions";

test("normalizes supported actions and includes read access for usable sections", () => {
  assert.deepEqual(
    normalizeWorkspaceAccess({
      "live-chat": ["send", "upload", "unknown"],
      contacts: ["delete"],
      notASection: ["read"],
    }),
    {
      dashboard: ["read"],
      "live-chat": ["read", "send", "upload"],
      contacts: ["read", "delete"],
    },
  );
});

test("section grants always allow reading but never imply an unselected edit", () => {
  const access = normalizeWorkspaceAccess({ contacts: ["create", "delete", "upload", "export"] });
  assert.equal(workspaceAccessAllows(access, ["contacts"], [
    { section: "contacts", action: "read" },
  ]), true);
  assert.equal(workspaceAccessAllows(access, ["contacts"], [
    { section: "contacts", action: "edit" },
  ]), false);
  assert.deepEqual(requiredWorkspaceAccess("/api/contacts/contact-id", "PUT"), [
    { section: "contacts", action: "edit" },
  ]);
});

test("permission options match real flow, chatbot, integration, and workspace actions", () => {
  assert.deepEqual(
    normalizeWorkspaceAccess({
      "flow-builder": ["export"],
      chatbot: ["upload", "export"],
      integration: ["create", "delete"],
      manage: ["create", "delete"],
    }),
    {
      dashboard: ["read"],
      "flow-builder": ["read", "export"],
      chatbot: ["read", "upload", "export"],
      integration: ["read", "create", "delete"],
      manage: ["read", "create", "delete"],
    },
  );
});

test("staff permissions are restricted to sections granted by the account owner", () => {
  const access = normalizeWorkspaceAccess({ contacts: ["edit"] });
  assert.equal(workspaceAccessAllows(access, ["dashboard"], [
    { section: "contacts", action: "edit" },
  ]), false);
});

test("filtered group contacts can be read by Contacts or Groups readers", () => {
  const requirement = requiredWorkspaceAccess("/api/contacts?groupId=group-id", "GET");
  assert.ok(requirement && typeof requirement === "object" && !Array.isArray(requirement));
  assert.equal(workspaceAccessAllows(
    normalizeWorkspaceAccess({ group: ["read"] }),
    ["group"],
    requirement,
  ), true);
  assert.equal(workspaceAccessAllows(
    normalizeWorkspaceAccess({ contacts: ["read"] }),
    ["contacts"],
    requirement,
  ), true);
  assert.equal(workspaceAccessAllows(
    normalizeWorkspaceAccess({}),
    [],
    requirement,
  ), false);
});

test("drops unsupported actions while retaining newly supported live chat deletion", () => {
  assert.deepEqual(
    normalizeWorkspaceAccess({
      "live-chat": ["delete"],
      "manage-templates": ["edit"],
      contacts: ["create"],
      integration: ["create", "delete"],
      catalogue: ["upload"],
      "wa-pay": ["delete", "export"],
    }),
    {
      dashboard: ["read"],
      "live-chat": ["read", "delete"],
      integration: ["read", "create", "delete"],
    },
  );
});

test("Create Campaign exposes only actions supported by its workflow", () => {
  assert.deepEqual(
    normalizeWorkspaceAccess({ "create-campaign": ["edit", "delete", "create"] }),
    {
      dashboard: ["read"],
      "create-campaign": ["read", "create"],
    },
  );
});

test("removes the unused staff Profile permission and keeps its placeholder page owner-only", () => {
  assert.deepEqual(
    normalizeWorkspaceAccess({ profile: ["edit"] }),
    { dashboard: ["read"] },
  );
  assert.equal(requiredWorkspaceAccess("/api/profile", "PUT"), "owner-only");
});

test("campaign launches require Create and Send, and CSV batches also require Upload", () => {
  assert.deepEqual(requiredWorkspaceAccess("/api/campaigns/header-media", "POST"), [
    { section: "create-campaign", action: "upload" },
  ]);
  assert.deepEqual(requiredWorkspaceAccess("/api/campaigns/campaign-id/enroll", "POST"), [
    { section: "create-campaign", action: "send" },
  ]);
  const quickLaunch = requiredWorkspaceAccess("/api/campaigns", "POST", { type: "QUICK" });
  const csvLaunch = requiredWorkspaceAccess("/api/campaigns", "POST", {
    type: "CSV",
    csvContacts: [{ phone: "+15551234567" }],
  });
  assert.deepEqual(quickLaunch, [
    { section: "create-campaign", action: "create" },
    { section: "create-campaign", action: "send" },
  ]);
  assert.deepEqual(csvLaunch, [
    { section: "create-campaign", action: "create" },
    { section: "create-campaign", action: "send" },
    { section: "create-campaign", action: "upload" },
  ]);
  assert.equal(workspaceAccessAllows(
    normalizeWorkspaceAccess({ "create-campaign": ["create"] }),
    ["create-campaign"],
    quickLaunch as RequiredAccess[],
  ), false);
  assert.equal(workspaceAccessAllows(
    normalizeWorkspaceAccess({ "create-campaign": ["create", "send"] }),
    ["create-campaign"],
    quickLaunch as RequiredAccess[],
  ), true);
  assert.equal(workspaceAccessAllows(
    normalizeWorkspaceAccess({ "create-campaign": ["create", "send"] }),
    ["create-campaign"],
    csvLaunch as RequiredAccess[],
  ), false);
});

test("separates live chat reading, sending, media upload, and permission-controlled deletion", () => {
  assert.deepEqual(requiredWorkspaceAccess("/api/conversations", "GET"), [
    { section: "live-chat", action: "read" },
  ]);
  assert.deepEqual(requiredWorkspaceAccess("/api/conversations/abc/messages", "POST"), [
    { section: "live-chat", action: "send" },
  ]);
  assert.deepEqual(requiredWorkspaceAccess("/api/conversations/abc/media", "POST"), [
    { section: "live-chat", action: "send" },
    { section: "live-chat", action: "upload" },
  ]);
  assert.deepEqual(requiredWorkspaceAccess("/api/conversations/bulk-delete", "POST"), [
    { section: "live-chat", action: "delete" },
  ]);
  assert.deepEqual(requiredWorkspaceAccess("/api/conversations/contact-id/profile", "PUT", {
    name: "Updated",
  }), [{ section: "live-chat", action: "edit" }]);
  const profileEditRequirement = requiredWorkspaceAccess("/api/conversations/contact-id/profile", "PUT", {
    name: "Updated",
  });
  assert.ok(profileEditRequirement && Array.isArray(profileEditRequirement));
  assert.equal(workspaceAccessAllows(
    normalizeWorkspaceAccess({ contacts: ["edit"] }),
    ["contacts", "live-chat"],
    profileEditRequirement,
  ), false);
  assert.equal(workspaceAccessAllows(
    normalizeWorkspaceAccess({ "live-chat": ["edit"] }),
    ["live-chat"],
    profileEditRequirement,
  ), true);
  assert.deepEqual(requiredWorkspaceAccess("/api/conversations/contact-id/profile", "PUT", {
    tags: [],
    groupIds: [],
  }), [
    { section: "live-chat", action: "edit" },
    { section: "group", action: "edit" },
  ]);
});

test("requires separate permissions for template management and account credentials", () => {
  assert.deepEqual(requiredWorkspaceAccess("/api/templates", "GET"), [
    { section: "manage-templates", action: "read" },
  ]);
  assert.deepEqual(requiredWorkspaceAccess("/api/templates", "POST"), [
    { section: "add-template", action: "create" },
  ]);
  assert.equal(requiredWorkspaceAccess("/api/user-profiles", "GET"), "owner-only");
  assert.equal(requiredWorkspaceAccess("/api/apikeys", "GET"), "owner-only");
});

test("maps only implemented module actions to staff permissions", () => {
  assert.deepEqual(requiredWorkspaceAccess("/api/campaigns/failed-id", "DELETE"), [
    { section: "campaigns-report", action: "delete" },
  ]);
  assert.deepEqual(requiredWorkspaceAccess("/api/integration/whatsapp/catalog/products", "POST"), [
    { section: "catalogue", action: "create" },
  ]);
  assert.deepEqual(requiredWorkspaceAccess("/api/integration/whatsapp/catalog/products/meta-id", "DELETE"), [
    { section: "catalogue", action: "delete" },
  ]);
  assert.equal(requiredWorkspaceAccess("/api/integration/facebook/connect", "POST"), "owner-only");
  assert.deepEqual(requiredWorkspaceAccess("/api/integration/facebook/status", "GET"), [
    { section: "integration", action: "read" },
  ]);
  assert.deepEqual(requiredWorkspaceAccess("/api/webhooks", "POST"), [
    { section: "integration", action: "create" },
  ]);
  assert.deepEqual(requiredWorkspaceAccess("/api/webhooks/hook-id", "DELETE"), [
    { section: "integration", action: "delete" },
  ]);
  assert.deepEqual(requiredWorkspaceAccess("/api/attributes", "PUT"), [
    { section: "manage", action: "edit" },
  ]);
  assert.deepEqual(requiredWorkspaceAccess("/api/agents", "POST"), [
    { section: "manage", action: "create" },
  ]);
  assert.deepEqual(requiredWorkspaceAccess("/api/agents/agent-id", "DELETE"), [
    { section: "manage", action: "delete" },
  ]);
  assert.deepEqual(requiredWorkspaceAccess("/api/conversations/contact-id/status", "PUT"), [
    { section: "live-chat", action: "edit" },
  ]);
  assert.deepEqual(requiredWorkspaceAccess("/api/groups", "POST", { name: "VIP" }), [
    { section: "group", action: "create" },
  ]);
  assert.deepEqual(requiredWorkspaceAccess("/api/groups", "POST", {
    name: "VIP",
    contactIds: ["contact-id"],
  }), [
    { section: "group", action: "create" },
    { section: "contacts", action: "edit" },
  ]);
  assert.deepEqual(requiredWorkspaceAccess("/api/tags", "POST", { name: "VIP" }), [
    { section: "group", action: "create" },
  ]);
  assert.deepEqual(requiredWorkspaceAccess("/api/manage/tags", "POST", { name: "VIP" }), [
    { section: "manage", action: "create" },
  ]);
  assert.deepEqual(requiredWorkspaceAccess("/api/manage/tags/tag-id", "DELETE"), [
    { section: "manage", action: "delete" },
  ]);
  const contactTagCreate = requiredWorkspaceAccess("/api/tags", "POST", { name: "VIP" });
  const manageTagCreate = requiredWorkspaceAccess("/api/manage/tags", "POST", { name: "VIP" });
  assert.ok(contactTagCreate && Array.isArray(contactTagCreate));
  assert.ok(manageTagCreate && Array.isArray(manageTagCreate));
  assert.equal(workspaceAccessAllows(
    normalizeWorkspaceAccess({ group: ["create"] }),
    ["group"],
    contactTagCreate,
  ), true);
  assert.equal(workspaceAccessAllows(
    normalizeWorkspaceAccess({ group: ["create"] }),
    ["group", "manage"],
    manageTagCreate,
  ), false);
  assert.equal(workspaceAccessAllows(
    normalizeWorkspaceAccess({ manage: ["create"] }),
    ["manage"],
    manageTagCreate,
  ), true);
  assert.deepEqual(requiredWorkspaceAccess("/api/contacts?groupId=group-id", "GET"), {
    anyOf: [
      { section: "contacts", action: "read" },
      { section: "group", action: "read" },
    ],
  });
  assert.deepEqual(requiredWorkspaceAccess("/api/contacts?search=919999999999", "GET"), {
    anyOf: [
      { section: "contacts", action: "read" },
      { section: "live-chat", action: "read" },
    ],
  });
  assert.deepEqual(requiredWorkspaceAccess("/api/contacts/contact-id/campaigns", "GET"), {
    anyOf: [
      { section: "contacts", action: "read" },
      { section: "campaigns-report", action: "read" },
      { section: "live-chat", action: "read" },
    ],
  });
  assert.deepEqual(requiredWorkspaceAccess("/api/contacts/contact-id", "PUT", { name: "Updated" }), [
    { section: "contacts", action: "edit" },
  ]);
  assert.deepEqual(requiredWorkspaceAccess("/api/contacts/contact-id", "PUT", { tags: [] }), [
    { section: "contacts", action: "edit" },
    { section: "group", action: "edit" },
  ]);
  assert.equal(requiredWorkspaceAccess("/api/contacts", "POST", { phone: "+919999999999" }), "owner-only");
  assert.deepEqual(requiredWorkspaceAccess(
    "/api/chatbot/flows/flow-id",
    "PUT",
    { status: "PUBLISHED" },
  ), [{ section: "chatbot", action: "publish" }]);
});

test("fails closed for unclassified APIs", () => {
  assert.equal(requiredWorkspaceAccess("/api/internal/unknown", "GET"), "owner-only");
});

test("always grants dashboard access to every staff profile", () => {
  assert.deepEqual(normalizeWorkspaceAccess({}), { dashboard: ["read"] });
  assert.deepEqual(normalizeWorkspaceAccess(null), { dashboard: ["read"] });
  assert.deepEqual(requiredWorkspaceAccess("/api/dashboard/summary", "GET"), [
    { section: "dashboard", action: "read" },
  ]);
});
