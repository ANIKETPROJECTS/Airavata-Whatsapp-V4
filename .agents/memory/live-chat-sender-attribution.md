---
name: Live Chat sender attribution
description: Displaying which workspace login sent an outbound Live Chat message.
---

In Live Chat, identify a sub-user's outbound message by that staff profile's display name. Identify a message sent by the main workspace account as **Admin**. Resolve legacy sender IDs only within the authenticated owner's staff profiles.

**Why:** The user asked to distinguish staff replies from main-account replies in the conversation history.

**How to apply:** Persist sender ID and display name on human-initiated outbound messages, return attribution in message history, and never resolve a sender across workspace ownership boundaries.
