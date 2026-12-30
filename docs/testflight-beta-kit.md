# Lexy Public TestFlight & Beta App Review Kit

Copy-paste materials for App Store Connect (**TestFlight → Test Information**, **Beta App Review Information**, **Build → What to Test**, and **App Privacy**).

---

## 1. TestFlight → Test Information

### App Name & Subtitle
- **App Name (26 / 30 chars):** `Lexy for Your Toyota/Lexus`
- **App Store Subtitle (30 / 30 chars):** `Fast App for Your Toyota/Lexus`

### Beta App Description (public TestFlight page)

> Fast app for your Toyota and Lexus — check your vehicle’s status and send remote commands using your existing Connected Services account.
>
> **What you can do in this beta:**
> - View fuel level, driving range, odometer, tire pressures, and door/window/moonroof/trunk/hood status at a glance
> - Lock and unlock doors, open/close trunk, start and stop the engine, flash lights, sound horn/hazards, and adjust remote climate & defrost settings (based on your vehicle’s supported capabilities)
> - Check your vehicle’s last parked location on a map and hand off directions to Apple Maps, Google Maps, or Waze
> - Inspect vehicle specifications, active connected service subscriptions, and vehicle nickname
> - Keep cached vehicle status fresh in the background without waking the car
> - Send redacted diagnostics and notes from **Settings → Report a Problem** if anything looks wrong on your vehicle
>
> **Requirements:** An active Lexus or Toyota Connected Services account with a vehicle already added in the official app (Remote Connect required for remote commands).
>
> Lexy is an independent app and is not affiliated with, endorsed by, or sponsored by Toyota Motor Corporation. Toyota and Lexus are registered trademarks of Toyota Motor Corporation.

### Feedback Email
- Use your App Store Connect developer email (testers can also submit redacted diagnostics directly in-app via **Settings → Report a Problem**).

### Privacy Policy URL (required for Public Link)
- After pushing `docs/privacy-policy.md` to `main`:
  - `https://github.com/ide/lexy/blob/main/docs/privacy-policy.md` (or your hosted privacy page using the same text from [`docs/privacy-policy.md`](privacy-policy.md)).

### Marketing URL (optional)
- `https://github.com/ide/lexy`

---

## 2. Build → What to Test (Release Notes for Testers)

> Welcome to the Lexy public TestFlight beta!
>
> Please try:
> - Signing in with your Toyota or Lexus account and verifying your vehicle’s photo, fuel/range, odometer, tire pressure, and door/window/trunk status
> - Testing remote commands supported by your vehicle (Lock/Unlock, Engine Start/Stop, Climate/Defrost)
> - Checking Last Parked location and Specs / Subscriptions
> - Pulling to refresh and checking background updates after leaving the app closed for a while
>
> Because vehicle telemetry varies across models, trims, powertrains (gas, hybrid, PHEV, EV), and regions, if anything looks missing, misformatted, or fails on your car, please tap **Settings → Report a Problem** (or the **Report a Problem** button on any error banner). Reports automatically redact personal info, tokens, VINs, and GPS coordinates, and you can preview the exact redacted text before sending.

---

## 3. Beta App Review Information

### Sign-In Required
- **Checked (Yes)**
- **Username:** `demo@example.com`
- **Password:** `demo`

### Review Notes (paste into App Store Connect)

> Lexy is an independent third-party iOS companion app for Toyota and Lexus owners using their existing Connected Services account.
>
> **Demo Account Instructions (no Lexus vehicle or 2FA required):**
> 1. On the Sign In screen, enter:
>    - Email: `demo@example.com`
>    - Password: `demo`
> 2. Tap **Sign In**. This signs into a built-in simulated 2026 Lexus IS 350 F SPORT (no real Lexus servers are contacted, no 2FA code is required, and no developer tools are shown).
> 3. **Features to test in the demo account:**
>    - **Status tab:** Vehicle card, fuel/range/odometer, Doors & Closures expandable list, Tire Pressure, Remote Controls (Lock, Unlock, Start/Stop Engine, Trunk, Horn, Lights, Hazards — commands settle after ~3 seconds), Remote Climate & Defrost controls, and **Last Parked** map sheet (tap to open interactive map and directions hand-off).
>    - **Specs tab:** Vehicle specifications, details, and Connected Services subscriptions.
>    - **Settings tab:** Maps App selection, Vehicle Name editing, **Report a Problem** (with live preview of automatically redacted diagnostics), and **Sign Out**.
>
> **Notes on background refresh & permissions:**
> - Background App Refresh (`BGAppRefreshTask`) fetches only server-cached status for real accounts (never wakes the vehicle) and is skipped for the demo account.
> - No location permission is requested; parked coordinates come from the vehicle’s own telemetry and map directions hand off to the user’s installed Maps app.
> - Export Compliance: `ITSAppUsesNonExemptEncryption` is set to `false` in `Info.plist` (standard HTTPS/TLS only).

---

## 4. App Privacy (App Store Connect Nutrition Label)

When configuring **App Privacy** for TestFlight / App Store:

| Data Type | Collected? | Linked to User? | Used for Tracking? | Purpose |
|---|---|---|---|---|
| **Diagnostics → Other Diagnostic Data** | Yes | No | No | App Functionality (redacted API shapes, error traces, app/OS/device model) |
| **User Content → Customer Support** | Yes (optional) | No | No | App Functionality (notes & vehicle description voluntarily sent via Report a Problem) |
| **Identifiers → Device ID** | Yes | No | No | App Functionality (random app-scoped anonymous UUID linking reports from the same device) |
| **Everything else** (Contact Info, Location, Financial, Browsing, Search, Usage Data) | No | — | — | Vehicle location & account data stay strictly on-device / direct to Lexus |

---

## 5. Pre-Submission Checklist (Already Verified in Binary)

- **App Icon:** `1024×1024` PNG, opaque (`hasAlpha: no`) compiled into `Assets.car` (`exact/lexy/assets/icon.png`).
- **Demo Car Image:** Remote HTTPS URL (`delivery.vcr.assetscs.toyota.com`), not embedded in bundle.
- **Privacy Manifest (`PrivacyInfo.xcprivacy`):** Declares `NSPrivacyTracking = false`, `SystemBootTime` (`35F9.1`), `UserDefaults` (`CA92.1`), and `FileTimestamp` (`C617.1`).
- **Export Compliance:** `ITSAppUsesNonExemptEncryption = false` set automatically in `exact/ci/package.sh`.
- **Entitlements & Signing:** `beta-reports-active = true` and secure `--timestamp` applied automatically for App Store distribution profiles.
- **Developer Mode:** Hidden by default; `demo@example.com` works directly from normal Sign In with no developer tools or `"Simulate Server Errors"` toggle exposed.
