---
name: Safe performance rollout
description: Non-destructive rollout requirements and why conversation parity must include concurrent writers.
---

Performance migrations must be additive, idempotent, automatic after listening, and process all tenants in batches of 500 with a pause. Never use index synchronization, destructive collection changes, or legacy replacements.

**Why:** The operator deploys by pulling code and restarting an external server, without running migration scripts. Existing business records must remain intact.

Conversation optimization must preserve full response fields, lifecycle states, unread counts and ordering. Keep the legacy path until a tenant's backfill and parity verification succeed. Once verified, preserve its fast-path marker during ordinary restarts. Verify incomplete tenants in bounded snapshot batches, not one tenant-wide transaction.

**Why:** The shared MongoDB can receive messages from another still-running instance during rollout. Comparing two ordinary reads can report differences caused by concurrent traffic; use consistent snapshots and retain the fallback on mismatch. A single all-history transaction exceeded MongoDB's transaction lifetime for large tenants, while repeated campaign-count reconciliation added avoidable database load.

**How to apply:** Treat new summaries as derived data only. Preserve newer live writes during backfill and do not enable an unmatched tenant merely to report completion. Use short snapshot batches for parity. If a startup-only recheck interrupted a prior successful verification, restore that marker only when its saved parity still matches and no write/watcher failure invalidated it. Clear saved parity after such failures, and run campaign-count reconciliation once per tenant.
