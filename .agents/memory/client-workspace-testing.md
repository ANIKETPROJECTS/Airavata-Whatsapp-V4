---
name: Client workspace testing boundary
description: Validate Airavata changes without signing into customer workspaces.
---

Do not sign into client workspaces for testing. Use a dedicated QA workspace only when the user explicitly provides one; otherwise use local tests and non-authenticated backend checks.

**Why:** The user clarified that these accounts belong to clients and asked us to fix issues without signing into them.

**How to apply:** Do not attempt signed-in UI checks without an approved QA account. Report those checks as not done instead of accessing a client tenant.
