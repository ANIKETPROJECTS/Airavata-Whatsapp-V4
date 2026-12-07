---
name: Standalone mobile deployment boundary
description: The user's deployment requirement for the Airavata mobile APK and its impact on WhatsApp features.
---

The user requires an installable Android APK that does not depend on Expo Go, Replit hosting, or another externally hosted deployment.

**Why:** This is a stated product requirement. A server-free APK cannot retain the current WhatsApp Cloud live-chat, webhook, and campaign functionality; those require a reachable backend and Meta connectivity.

**How to apply:** Before choosing a build or release architecture, distinguish an installable APK from a server-independent app, then confirm whether the user accepts a backend they control or wants offline-only behavior.
