---
name: Standalone mobile deployment boundary
description: The user's APK installation and API-hosting requirements for the Airavata mobile app.
---

The user wants an installable Android APK that clients can run without Expo Go. The app should call their deployed API at app.atwassup.com rather than relying on Replit's development or deployment host.

**Why:** The user clarified that their own domain is already deployed and should back the APK's API calls. A standalone APK means Expo Go is not needed; it still depends on that reachable backend and Meta connectivity for live WhatsApp features.

**How to apply:** Use app.atwassup.com as the release API fallback while allowing the injected preview domain during Replit development. Explain that WhatsApp live chat, campaigns, and sync require the deployed backend to remain reachable.
