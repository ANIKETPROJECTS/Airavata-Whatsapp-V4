---
name: ATwassup Smart Bot fallback
description: Product behavior for tenant-specific AI fallback replies to WhatsApp customers.
---

ATwassup Smart Bot is an optional per-tenant fallback using that tenant's API key, encrypted at rest, and a separate OpenAI vector store for approved business information. Retrieve relevant facts with File Search instead of resending the full knowledge text on every turn. Older tenants without an index should create it on first use, with a temporary approved-knowledge prompt fallback if indexing fails. Keyword triggers take priority; unmatched free text during an active flow can go to AI without clearing the flow. The AI keeps recent conversation context until five minutes of inactivity; resolving the chat or an opt-out ends the session. The model must not invent business facts.

**Why:** The feature should spend model calls only on messages existing keyword automation cannot handle, reduce repeated prompt tokens, and keep provider billing credentials and business facts tenant-scoped.

**How to apply:** Preserve the Master Admin toggle, per-user encrypted API key, vector-store mapping and recovery lifecycle, keyword precedence, active-flow continuation after AI side answers, short tenant-scoped message history, and inactivity/human/opt-out end conditions when changing inbound WhatsApp handling.
