---
name: Workspace package installs
description: Dependency installation behavior for the Airavata pnpm monorepo.
---

In this pnpm monorepo, package installation must target the owning workspace package. A root-level add can fail with the workspace-root guard or place the dependency where the frontend cannot resolve it.

**Why:** The package-management helper defaults to the workspace root, while Airavata's runtime dependencies belong in the frontend artifact package.

**How to apply:** For a frontend-only dependency, use the Airavata workspace filter when installing and verify both that package.json and pnpm-lock.yaml record the dependency.

When the Replit package firewall returns 403 for a locked tarball, check the package's current compatible release and update the parent dependency before retrying. This workspace currently requires Node.js 22 and root overrides for `cross-spawn` and `websocket-driver` because the firewall blocked the versions selected by Expo/Firebase; do not remove those overrides without rechecking the firewall and runtime requirements.

**Why:** A full workspace install failed repeatedly on blocked transitive tarballs; upgrading the runtime and using compatible firewall-available releases allowed all four artifact workflows to install.

**How to apply:** Preserve the root overrides and Node.js 22 runtime while resolving dependency updates, and verify a full `pnpm install` before restarting workflows.