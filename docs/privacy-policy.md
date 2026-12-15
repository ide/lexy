# Lexy Privacy Policy

**Effective date:** December 15, 2026

Lexy is an independent iOS client for checking your vehicle’s status and sending remote commands using your existing Toyota or Lexus Connected Services account.

## 1. Account Credentials & Vehicle Data

- **Direct sign-in:** Your email, password, and two-factor verification code are sent directly from your iPhone to Toyota / Lexus Connected Services. Lexy never stores your password or verification code and never transmits them to any third-party server.
- **On-device storage:** Session tokens are stored in the iOS Keychain. Cached vehicle readings (fuel/range, odometer, door/window/lock state, tire pressure, climate settings, specifications, subscriptions, and last parked location) are stored locally in an on-device SQLite database so the app opens quickly and works offline. Signing out deletes your session tokens and cached vehicle data from the device.
- **No vehicle data on our servers:** Lexy does not operate a relay server for your Toyota or Lexus account and does not collect or store your live vehicle location, VIN, or personal account details.

## 2. Diagnostics & User Feedback

To help diagnose compatibility issues across different vehicle models, trims, model years, and regions, Lexy includes an in-app **Report a Problem** screen and automatic error reporting for unexpected API or decoding errors (when you are signed in to a real account, not demo mode):

- **What is sent:**
  - Any notes and vehicle description you choose to type into the feedback form.
  - An **anonymous device ID** (a random UUID generated on your iPhone) used only to correlate reports from the same device.
  - App version, framework version, iOS version, iPhone hardware identifier, locale, and time zone.
  - Vehicle metadata (model year, make, model, grade, generation, region, fuel type, capabilities) and redacted API payload shapes / recent error and session events from the current app launch (up to 24 hours prior).
- **Automatic redaction before leaving your device:** Before any diagnostic report is saved or uploaded, Lexy automatically strips passwords, access/refresh/ID tokens, cookies, email addresses, phone numbers, vehicle nicknames, street addresses, and GPS coordinates, and masks VINs to only the World Manufacturer Identifier, model-year character, and a truncated one-way hash. You can inspect the exact redacted payload in **Settings → Report a Problem → Redacted Diagnostics** before sending.
- **Where reports are stored:** Reports are sent over HTTPS to our Expo-hosted reporting service and retained only as long as needed to investigate and fix app issues.

## 3. No Tracking or Advertising

- Lexy does not display ads, does not include third-party advertising or analytics SDKs, and does not track you across apps or websites (`NSPrivacyTracking = false`).
- Diagnostics are not linked to your name, email address, or Toyota / Lexus account.

## 4. Deleting Your Data

- **On your device:** Sign out in **Settings → Sign Out** or delete the Lexy app from your iPhone.
- **Submitted diagnostic reports:** To request deletion of diagnostic reports submitted from your device, copy your **Anonymous Device ID** from **Settings → Report a Problem** and email us using the feedback contact listed on TestFlight.

## 5. Third-Party Services

- **Lexus / Toyota Connected Services:** Used directly by your iPhone to authenticate and communicate with your vehicle, subject to Lexus / Toyota’s own privacy policy and terms.
- **Maps apps (Apple Maps, Google Maps, Waze):** If you choose to open your vehicle’s parked location for directions, the coordinates are handed directly to the maps app you select on your device.
