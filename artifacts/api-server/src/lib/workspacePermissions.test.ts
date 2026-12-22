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
      "live-chat": ["read", "send", "upload"],
      contacts: ["read", "delete"],
    },
  );
});

test("separates live chat reading, sending, media upload, and deletion", () => {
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

test("fails closed for unclassified APIs", () => {
  assert.equal(requiredWorkspaceAccess("/api/internal/unknown", "GET"), "owner-only");
});
