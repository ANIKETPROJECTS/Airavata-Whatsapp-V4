---
name: Master Admin staff profile management
description: Editing staff login credentials and permissions from the Master Admin workspace editor.
---

Master Admin must be able to edit each workspace's staff-profile name, email, password, active status, section access, and individual actions from that workspace's user editor. A staff profile must always be matched by both its own ID and its owning workspace ID.

**Why:** The user asked to manage staff details and permissions from Master Admin without opening the workspace owner's login.

**How to apply:** Use an authenticated Master Admin endpoint scoped to the selected owner, preserve password hashes, validate email uniqueness and password bounds, normalize permissions through the shared workspace policy, and invalidate that staff profile's authentication/permission caches after saving.
