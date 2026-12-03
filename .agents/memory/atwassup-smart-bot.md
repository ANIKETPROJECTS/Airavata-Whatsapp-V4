---
name: ATwassup Smart Bot fallback
description: Product behavior for tenant-specific AI fallback replies to WhatsApp customers.
---

ATwassup Smart Bot is an optional per-tenant fallback using the server-held OpenAI GPT-6 Luna API key and that tenant's approved business information. Keyword-triggered flows and active chatbot sessions take priority. The AI keeps recent conversation context until five minutes of inactivity; resolving the chat or an opt-out ends the session. The model must not invent business facts.

**Why:** The feature should spend model calls only on messages existing keyword automation cannot handle, while preventing one tenant's business facts from reaching another tenant.

**How to apply:** Preserve the Master Admin toggle and per-user knowledge, keyword/active-flow precedence, tenant-scoped message history, and inactivity/human/opt-out end conditions when changing inbound WhatsApp handling.
