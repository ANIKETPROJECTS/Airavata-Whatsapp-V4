---
name: Sub-user permission freshness
description: Keeping staff permission changes effective across multiple API workers.
---

Load the staff profile and its active status from MongoDB for each authenticated request instead of using process-local permission caches.

**Why:** PM2 and other multi-worker deployments do not share local caches, so permission revocations or deactivation can remain stale on a worker that did not receive the update.

**How to apply:** When changing staff authorization or account status, verify the server path does not rely on a per-process cache; keep owner account caching separate if appropriate.
