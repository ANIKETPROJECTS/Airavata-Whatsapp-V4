---
name: Staff profile seat limits
description: Per-workspace limits for staff login profiles and how lowering a limit affects existing profiles.
---

An unset or null staff-profile limit means unlimited. Lowering a workspace limit never removes or deactivates existing staff profiles; it only blocks new profiles until the live count is below the limit. Keep profile creation, deletion, and limit changes serialized against the owning workspace so concurrent requests cannot exceed the cap.

**Why:** A quota should control future growth without unexpectedly revoking staff access or deleting account data.

**How to apply:** Show the current count and configured limit in Master Admin and the workspace staff-profile area. Enforce the limit on the server, not only by disabling the create button.
