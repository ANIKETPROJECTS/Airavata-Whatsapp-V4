# AtWassup Live Chat Mobile

Standalone Expo/React Native app for the Live Chat module. This folder does not
depend on the monorepo's shared API client and does not modify the web app or API.

## Configuration

Copy `.env.example` to `.env` and set `EXPO_PUBLIC_API_URL` to the HTTPS API
origin. The default is `https://app.atwassup.com`. The app reads this value only
in `lib/apiConfig.ts`; never put credentials or tokens in the environment file.

Authentication uses the existing `/api/auth/login` response token, stores it in
Expo SecureStore, sends it as a Bearer token, and omits cookies. A 401 clears the
token and returns to login.

## Live Chat behavior

- Conversation polling: 10 seconds; selected conversation messages: 5 seconds.
- Polling pauses while the app is backgrounded or the chat route is not focused,
  then refreshes immediately when the app returns to the foreground.
- Media uploads and the authenticated media proxy use the same Bearer token.
- Push notifications are not required. The in-app notification center is
  available; device push registration is intentionally not configured.

## Local native APK

This README intentionally omits native Android project-generation and APK-build
commands. The Android SDK, Gradle wrapper, and signing setup must be prepared on
the development PC. Once generated locally, the expected release APK location
is `android/app/build/outputs/apk/release/app-release.apk`.

## Live-backend smoke checklist

1. Sign in with a tenant account and verify an invalid password shows an error.
2. Open a conversation and confirm status tabs, unread counts, and recent messages.
3. Send a text reply while the 24-hour window is open; confirm it appears in the
   conversation.
4. Send an approved template when the window is closed.
5. Send an image or document and open/download inbound media.
6. Background and foreground the app; confirm refresh resumes and connection
   errors show a reconnecting banner.
7. Sign out, then verify the next API request requires login again.
