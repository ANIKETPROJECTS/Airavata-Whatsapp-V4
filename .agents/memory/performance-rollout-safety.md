---
name: Safe performance rollout
description: Non-destructive rollout requirements and why conversation parity must include concurrent writers.
---

Performance migrations must be additive, idempotent, automatic after listening, and process all tenants in batches of 500 with a pause. Never use index synchronization, destructive collection changes, or legacy replacements.

**Why:** The operator deploys by pulling code and restarting an external server, without running migration scripts. Existing business records must remain intact.

Conversation optimization must preserve full response fields, lifecycle states, unread counts and ordering. Keep the legacy path until a tenant's backfill and parity verification succeed. Once a tenant is verified, preserve its fast-path marker during ordinary server restarts; do not force every verified tenant through a full-history parity scan while serving requests.

**Why:** The shared MongoDB can receive messages from another still-running instance during rollout. Comparing two ordinary reads can report differences caused by concurrent traffic; use a consistent snapshot and retain the fallback on mismatch. Rechecking all large tenants at every startup disabled the fast path and made Dashboard and Live Chat wait on expensive legacy aggregations.

**How to apply:** Treat new summaries as derived data only. Preserve newer live writes during backfill and do not enable an unmatched tenant merely to report completion. Run fresh verification explicitly when needed; ordinary restarts should leave already-verified tenants on the fast path.
