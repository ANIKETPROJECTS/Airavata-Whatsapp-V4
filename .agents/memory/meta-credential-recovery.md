---
name: Meta credential recovery
description: Safe reconnect and recovery behavior for encrypted tenant WhatsApp credentials.
---

Never remove a working Meta credential before a replacement Embedded Signup has completed and the new encrypted credential has been saved. A legacy credential may be restored only after an explicit user action, by the authenticated owner, and only when that owner's tenant database has no credential.

**Why:** Clearing credentials before opening signup leaves the workspace disconnected if the user cancels or Meta rejects the flow. The old shared-database copy can survive tenant migration, but it must not overwrite newer tenant credentials or expose token material. A restored, working tenant credential can also be hidden by a stale `metaWabaConnected` profile flag.

**How to apply:** Keep the existing credential through reconnect attempts. For legacy recovery, query by the authenticated user ID, verify the encrypted value can be decrypted, copy it without returning or logging credential contents, and activate the user's connection only after the copy succeeds. When the profile flag may be stale, show the dashboard connection summary only after the authenticated tenant's live phone-number endpoint returns data.

The dashboard's green WhatsApp connection state does not prove Meta still accepts the webhook subscription token. Meta can reject a subscription refresh while the saved connection remains visible as connected; after reauthorization, new chatbot replies may resume without rebuilding the flow.

**Why:** Inbound delivery subscription and the stored WABA/phone mapping are separate states, and treating a subscription error as a disconnected account caused repeated reconnect prompts.

**How to apply:** When messages are missed but keyword executions appear, inspect webhook-subscription authorization separately from chatbot trigger matching. Reconnect only when Meta's authorization actually needs renewal; do not ask the user to repeat signup just because the dashboard's connection button remains visible.