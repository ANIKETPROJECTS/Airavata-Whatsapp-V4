import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeWorkspaceAccess,
  requiredWorkspaceAccess,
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

test("drops unsupported actions while retaining newly supported live chat deletion", () => {
  assert.deepEqual(
    normalizeWorkspaceAccess({
      "live-chat": ["delete"],
      "manage-templates": ["edit"],
      integration: ["create", "delete"],
      catalogue: ["upload"],
      "wa-pay": ["delete", "export"],
    }),
    {
      dashboard: ["read"],
      "live-chat": ["read", "delete"],
    },
  );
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
