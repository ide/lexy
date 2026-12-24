# Lexy on Exact

Lexy as an iPhone app written for Exact3, separate from the Expo app at the repository root. Contract, Exact's language for screens, declares the screens and makes their decisions. TypeScript does the I/O, compiled to bytecode for Ibex, Exact's JavaScript engine. Swift adds what only iOS can do: the Keychain, SQLite, HTTP, MapKit, and UIKit's lists and motion.

What each screen does is in [`../specs/`](../specs/), with what differs on Exact under its Platform notes.

## Set up

Check out `expo/exact` at the commit in [`ci/pins.sh`](ci/pins.sh), beside this repository or where `EXACT3` says, as an absolute path. Build its tools there:

```sh
cargo build --locked --bin exact --bin exact-apple-tool --bin exact-ts-build --bin contract
```

On Apple Silicon, `EXACT_TS_TOOLS_DIR` names a folder with the TypeScript tools: `bin/exact-ts-build`, a link to the binary from the command above; `bin/esbuild` from `@esbuild/darwin-arm64@0.28.2`; and `lib` from `@typescript/typescript-darwin-arm64@7.0.2`.

## Build and check

Run these from `exact/lexy`:

```sh
bun exact.mjs check
../../../exact/target/debug/exact check ios
bun exact.mjs ios
bun exact.mjs device
```

- `bun exact.mjs check` compiles the Contract types and iOS plan.
- `exact check ios` checks the contracts and what iOS admits.
- `bun exact.mjs ios` and `device` build the app with Exact's core product, so that the simulator runs the compiled links and colors that a device does. They add what Exact's build leaves out, such as the privacy manifest, the icon, the light and dark launch colors, and iPhone as the only device, check that `Info.plist` has the links, the background task and the rest that `app.json` asks Exact for, then print the bundle's path. The simulator's bundle is signed. The device's is not, as the [archive](#install-on-a-device) signs it.

## App structure

| File | Responsibility |
| --- | --- |
| `lexy/app.contract` | Resources, actions, timers, and navigation |
| `lexy/model.contract` | Data shapes and display rules |
| `lexy/sign-in.contract` | Sign-in screens |
| `lexy/status.contract` | Status dashboard and remote controls |
| `lexy/specs.contract` | Vehicle specifications and connected services |
| `lexy/settings.contract` | Settings and vehicle name |
| `lexy/developer.contract` | Developer tools, local timings and the session log |
| `lexy/map.contract` | Last Parked sheet |
| `lexy/feedback.contract` | The feedback form |
| `lexy/app.ts` | The app's grants and the exports that Exact calls |
| `lexy/data.ts` | The sources that Contract names, each run as one turn |
| `lexy/lexus.ts` | Requests to Lexus, with the session they carry |
| `lexy/oauth/` | The OAuth and OpenID Connect client that keeps the session |
| `lexy/sign-in.ts` | The sign-in tree, sign-out and the demo's switch |
| `lexy/vehicle.ts` | Vehicle reads, commands and the background refresh |
| `lexy/closures.ts` | Doors and windows folded over earlier snapshots |
| `lexy/readings.ts` | Saved cars and their last good readings |
| `lexy/database.ts` | The SQLite schema and the person's choices |
| `lexy/device.ts` | Maps apps, links, the clipboard and haptics |
| `lexy/session-log.ts` | The session log |
| `lexy/reports.ts` | Records of calls, problem reports and their queue |
| `lexy/diagnostics.ts` | A report's fields, limits and redaction |
| `lexy/performance.ts` | Launch and screen timings |
| `lexy/demo.ts` | Local demo server and sign-in previews |
| `lexy/turn.ts` | What one call keeps for the next |
| `lexy/host.ts` | Keychain, SQLite, HTTP and UIKit calls |
| `lexy/modules/lexy-host/ios/` | The native side of those calls: turns, the Keychain, HTTP, renewals, SQLite and the device |
| `lexy/modules/apple/Lexy.swift` | The native views, and the app's life cycle |
| `lexy/modules/apple/Presentation.swift` | What each `hatch` does to its element in UIKit |
| `lexy/modules/apple/SettingsPages.swift` | What each settings page says |
| `lexy/modules/apple/SettingsList.swift` | A settings page as a UIKit list |
| `lexy/modules/apple/VehicleMap.swift` | The vehicle's map and the dashboard's picture of it |
| `lexy/modules/apple/BackgroundRefresh.swift` | The schedule of the background refresh |
| `experiments/` | Checks on Exact's engine, and checks of captures from a simulator |
| `ci/` | The phases of a device build |
| `reports-backend/` | The service that keeps problem reports |

`lexy/screens.check.ts`, `lexy/sign-in.check.ts` and `test-support/` describe behavior for a test driver that Exact3 does not have. No command runs them.

## Runtime rules

Launch and saved data:

- UIKit draws the launch background. The compiled app holds no one's vehicle.
- A launch reads the account's cars and the first one's readings in a single query. With a usable status, the dashboard opens at once and stays up while the first reads replace what it shows. Otherwise the skeleton stays until the first status, tires, climate and supported engine reads settle for that VIN.
- Raise `CACHE_VERSION` in `lexy/readings.ts` when a saved row's meaning changes, not when a field is added. A row without a version has the current meaning. A row of another version, or one that lacks a required field, counts as none until a read replaces it. SQLite's `user_version` tracks the schema separately.

Calls:

- The host runs one source at a time, each in a JavaScript realm of its own (`TurnGate.swift`), so no source sees another's half-written state and two never renew the session at once. When Exact lets go of a source, as when a newer read replaces it, the next one starts as soon as nothing of the source is still being written. A request that it sent to Lexus goes on, but its reply is dropped.
- After discovery, the status, tire, climate and spec reads go out together, with the engine and subscription reads where the car has them. So do the reads after a wake-up. Each source then claims its own reply in turn.
- A pending resource keeps its last answer, which the screens may show.
- A failed or malformed reply keeps the last valid vehicle, telemetry, engine state and climate settings. A successful reply without vehicles is a result of its own.
- Every refresh reads the climate settings and the engine's state with the status: a sign-in, a launch, a return to the app and a pull. A refresh that asks the car to report reads them once it has asked. The polls that confirm a lock read only the status and the tires.
- A command is confirmed only by a newer vehicle report that agrees with it.
- A source answers what went wrong. It fails without an answer only when the device refuses what it reads or writes, as a locked Keychain does. The mutation's `then` does not run then, so give each one that a person starts an `on failed` that ends the wait and says so.
- Sparse snapshots keep older window and opening readings with their original times. Another VIN starts a history of its own.
- Replies must match the shapes that Contract declares. Decode at the I/O boundary, and decide in Contract.

The session:

- A request carries the access token that the session holds. When the gateway refuses it with a 403 or a 401, the request renews the token once and goes out again.
- Lexus spends the refresh token that it is sent. The host therefore sends the renewal itself (`Renewal.swift`), and puts the new refresh token into the Keychain before it answers, even when Exact has let go of the read that asked. The next source waits until that is done.
- A token that the gateway refuses right after its renewal is not renewed again until the gateway's `Date` says that it has expired or, its expiry unknown, that a minute has passed since the refusal. Until then, reads fail with the refusal. A refusal without a `Date` renews as any other does.
- The host asks iOS for background time during a renewal, so that leaving the app does not cut it off. iOS may end that time early.
- A failed renewal keeps the session unless Lexus refuses the refresh token, asks for a new sign-in with an OpenID Connect error, or sends an ID token that fails its checks. Those end the session and empty the vehicle data.
- A renewal that Lexus refuses with a timeout (408) or a rate limit (429) fails the read with that status. Another 4xx reply fails it with a 401, as the gateway refusing the renewed token does. Status and Specs then keep the vehicle data under a banner that offers Sign Out, until a read succeeds. Lexus's token endpoint sends such a refusal, a 403 that is not an OAuth reply, while the phone is in another region.
- A sign-out forgets the session before it asks Lexus to revoke the refresh token, so the session is gone whether or not Lexus answers.

Views and timings:

- UIKit supplies the content margins and vertical insets. Keep alerts and popovers outside scroll views: the text of a hidden one still counts toward the scrollable area, and can make a vertical page scroll sideways.
- Performance shows the time from the process's start, or from a route change reaching UIKit, to the next display link callback. That is not when a frame reaches the screen, nor when the screen responds. The device keeps the samples of the past week, up to 200, and uploads none.
- The app runs the plan in its bundle. Updates need an Exact3 delivery root signed for the app, and metadata for it in `lexy/delivery.json`; the update key in `app.json` does not replace them.

## Demo

Try Demo signs in to a Lexus in memory, so it needs no account and commands no car. Vehicle reads take about a second, and the car acts on a command about three seconds after accepting it, which exercises loading and reconciliation. An access token lasts an hour of the app's clock. The demo's gateway then answers a 403, as Lexus's does, and a renewal takes about a second and rotates the refresh token. A spent one ends the session, as with Lexus, so a rotation that gets lost shows in the demo too. The sign-in takes any email and password except the password `wrong`, and asks for no code. Settings → Demo → Simulate Server Errors makes every write fail.

Login Flow, in Developer Tools, walks through the delivery methods, the code and each error with canned replies, and keeps nothing.

Live sign-in and vehicle commands need a device and a Lexus account to check.

## Check on a simulator

Use a simulator of your own. Install the bundle that `bun exact.mjs ios` prints, launch it, and open the developer link before choosing Try Demo:

```sh
xcrun simctl install "$UDID" <bundle>
xcrun simctl launch "$UDID" org.exact.skeleton.lexy-core.release
xcrun simctl openurl "$UDID" lexy://developer
```

Check Status, Last Parked, Specs and Settings. Unfold the Duo, scroll to the bottom of Status, and overscroll. The footer should settle above the bottom edge and show relative times. The checks below read captures from [`axe`](https://github.com/cameroncooke/AXe) and `simctl`; keep captures of your own account on your computer.

### Launch and account changes

- Record a relaunch of the demo with the Duo unfolded, and step through the first dashboard frames. The saved engine, climate switch, temperature and both defrost buttons should appear together, even while a refresh runs. Repeat with climate off and another temperature.
- Relaunch folded after saving the car unfolded. The image comes from Exact's encoded HTTP cache at the new size, and a late one fades in once. Folding again keeps the image on screen.
- Rename the demo vehicle, sign out from Settings, and sign in again with Try Demo without ending the app. Settings should give way straight to sign-in, and the next dashboard should show loading cards until its own readings settle. The old name and map should not appear, even with the same VIN. With Reduce Motion on, both changes happen in place.
- Sign out of the demo and relaunch while signed out. The credentials should appear both times.

### Tabs

Record the light-mode demo in portrait on an iPhone 18 Pro. Start on Status, then visit Specs, Settings, Status, Settings, Specs, Status and Settings, and stop. The check needs ffmpeg, and finds frames without dark pixels between the bars. Watch the recording for stale content or a wrong selection too.

```sh
xcrun simctl io "$UDID" recordVideo tabs.mp4
node ../experiments/TabFrames.mjs tabs.mp4
```

### Status


**Pending words.** Start the engine and confirm Lock while "Starting" still shows. "Locking" should join its rhythm within 200 ms, and as each command settles, only its own word should return to full opacity. Repeat across a change of tab, then with Reduce Motion on, where both words stay still.

**Command colors.** With the whole control grid visible on an unfolded Duo, capture the idle tree, open the Unlock confirmation, and record from there through "Unlocked" without scrolling. Repeat for Lock and Start. The check tells a tinted symbol from a tint over its tile.

```sh
axe describe-ui --udid "$UDID" > controls.json
# Open the confirmation, start recording, then confirm the command
axe record-video --udid "$UDID" --fps 20 --scale 0.5 --output command.mp4
node ../experiments/CommandTiles.mjs controls.json command.mp4
```

**Loading layout.** Compare the loading cards with the live ones on a phone and in each Duo posture, in both rotations. Choose Loading in Developer Tools → Data State, and take the screenshot at the top of Status. Switch back to Live, and capture the tree at the same position. The loading controls are inert, so the check compares the edges they draw with the live ones' accessibility frames.

```sh
directory=$(mktemp -d)
axe screenshot --udid "$UDID" --output "$directory/status-loading.png"
# Switch to Live and return to Status
axe describe-ui --udid "$UDID" > "$directory/status-live.json"
xcrun swift ../experiments/StatusSkeleton.swift "$directory/status-live.json" "$directory/status-loading.png"
```

### Last Parked

Record the light-mode demo on an iPhone 18 Pro with the sheet at its full height. Pull the grabber down, reverse quickly, and let the sheet settle. The button should keep to the sheet's bottom throughout.

```sh
node ../experiments/LastParked.mjs last-parked.mp4
```

### Settings

Capture the accessibility tree and the screenshot together, with Maps App and Name fully visible. The check compares each group's rounded corners with the page around them and the row's fill. Repeat on both displays, in both appearances, and while holding a row.

```sh
directory=$(mktemp -d)
axe describe-ui --udid "$UDID" > "$directory/settings.json"
axe screenshot --udid "$UDID" --output "$directory/settings.png"
xcrun swift ../experiments/SettingsCorners.swift "$directory/settings.json" "$directory/settings.png"
```

To compare the separators around a held row with UIKit's, capture the Data State row and a middle row of a plain `UICollectionView` with `UICollectionLayoutListConfiguration(appearance: .insetGrouped)`. Use the same runtime and appearance, left to right in portrait, and rows with inset separators above and below. Save each capture as `<prefix>.json` from AXe, `<prefix>.png` at rest and `<prefix>-held.png` while holding the row without scrolling. The argument after the reference's prefix is its row's accessibility identifier. Repeat in light and dark.

```sh
xcrun swift ../experiments/SettingsCorners.swift --highlight "$directory/uikit" "$referenceRowID" "$directory/lexy"
```

Open Session with a saved log. The summary should reserve a line for each value, and Copy Log should stay in place when single-line values arrive. Long values can wrap.

### Forms and the keyboard

Check Vehicle Name, the signed-out screen and Login Flow with the software keyboard up. Type a draft name before folding, then capture the same edit flat, in book mode, folded and on a tabletop, including a fold straight from flat. Once the keyboard settles, Save, Sign In and Verify must be fully visible. Repeat the code step after Resend Code, whose notice must clear the Done accessory above the number pad. Use made-up data. The check takes `name`, `login` or `code`, and this captures one of its postures:

```sh
axe describe-ui --udid "$UDID" > "$directory/flat.json"
node ../experiments/DuoForms.mjs name "$directory/flat.json" "$directory/book.json" "$directory/folded.json" "$directory/tabletop.json"
```

For the keyboard's keys and Back, use Login Flow's Email or SMS scenario in one posture with the English software keyboard. Capture the tree after typing an email, pressing Next, typing a password, choosing Email after Go, going Back, choosing Text message, and submitting a code with Done. After Back, wait until the method buttons are enabled.

```sh
node ../experiments/SignIn.mjs email.json next.json password.json code.json back.json text.json done.json
```

- Drag the email, password and code keyboards partway down and reverse, then drag each away. The keyboard should follow the finger.
- Record a wrong password and a resent code, and step through the first frames of each notice. Its icon and text should keep their places on the card.
- Go Back from the code and choose another method. Only that choice should open the code step again.
- Choose Network Failure on a tabletop. When the keyboard goes, Sign In and the error should stay above the hinge.

### Duo postures

On a folded Duo, swipe sideways on each tab. The title and cards should not move. Open More controls and Doors & Windows, unfold, fold again and repeat the swipes. Last Parked should still pan, its button should clear the bottom edge, and the side controls should stay reachable. Change the appearance with the app open, and check the other tabs.

## Install on a device

Run these from the repository root with the pinned Bun on `PATH`, Rust and Xcode installed, and the distribution identity in the unlocked signing keychain. `EXACT_IDENTITY` is the identity's fingerprint, `EXACT_PROFILE` the path of the ad hoc provisioning profile, and `EXACT_CI_BUILD_NUMBER` a build number above the installed app's.

```sh
bash exact/ci/ios.sh prepare
bash exact/ci/ios.sh archive
```

`prepare` installs the toolchains and the pinned Exact checkout with its tools; run it again when the pin changes. `archive` writes `exact/lexy/dist/Lexy.ipa`, signed with the ad hoc profile, for `app.ide.lexy`. On a phone it replaces the Expo app, which has that bundle ID too.
