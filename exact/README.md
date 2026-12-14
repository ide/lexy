# Lexy on Exact3

Use the `lexy-ios` branch of `expo/exact3` pinned in [`ci/pins.sh`](ci/pins.sh) in a sibling checkout, or set `EXACT3` to its absolute path. Build the tools in the Exact3 checkout.

```sh
cargo build --locked --bin exact --bin exact-apple-tool --bin exact-ts-build --bin contract
```

On Apple Silicon, point `EXACT_TS_TOOLS_DIR` at a directory containing `bin/exact-ts-build` linked to the debug binary, `bin/esbuild` from `@esbuild/darwin-arm64@0.28.2` and `lib` from `@typescript/typescript-darwin-arm64@7.0.2`. Run these commands from `exact/lexy`.

```sh
bun exact.mjs check
../experiments/demo.zsh
xcrun swiftc modules/apple/HTTP.swift ../experiments/HTTPCheck.swift -o "$TMPDIR/lexy-http-check"
"$TMPDIR/lexy-http-check"
../../../exact3/target/debug/exact check ios
bun exact.mjs ios
bun exact.mjs device
```

The checks build the Contract plan and TypeScript bytecode and exercise sign-in, cookie isolation and HTTP handling with synthetic responses. On macOS, `bun exact.mjs check` also opens the same database through a system directory and its alias, then checks that SQLite refuses a symlink at the database file. Both builds use the core product so the simulator exercises the same compiled links and color resolution as the device. The simulator build prints a signed bundle path. The device build prints an unsigned bundle path. Both builds compile the app icon and the light and dark launch colors. The local archive step signs the bundle with the Lexy ad hoc provisioning profile.

On a dedicated simulator, install the simulator bundle with `xcrun simctl install <UDID> <bundle>`. Launch with `xcrun simctl launch <UDID> org.exact.skeleton.lexy-core.release`, then run `xcrun simctl openurl <UDID> lexy://developer` and select “Try Demo”. Check Status, Last Parked, Specs and Settings. Unfold the Duo, scroll to the bottom of Status and release after overscrolling. The footer should settle above the bottom edge and show relative times.

UIKit draws the launch background. The compiled Exact3 plan and bytecode contain no personal dashboard snapshot. Lexy restores the local session and reads the account’s cars and primary vehicle’s readings in one SQLite statement. A usable saved status opens the dashboard immediately. Otherwise the skeleton stays in place until the first status, tires, climate and supported engine reads settle for that VIN. Subsequent refreshes keep the dashboard visible. Once the first refresh settles, the launch snapshot no longer supplies values. Keep `cacheVersion` stable for additive fields. The reader accepts unversioned rows with the required fields and ignores unknown versions or invalid answers until a refresh replaces them. SQLite’s `user_version` tracks the database schema separately.

Record a relaunch of the demo with the Duo unfolded. Step through the first dashboard frames. The saved engine, climate switch, temperature and both defrost buttons should appear together, even during refresh. Repeat with climate off and a different setpoint. Relaunch folded after caching the car unfolded. The image uses Exact’s encoded HTTP cache and the layout of the new window. A late image fades in once. Folding again should keep the current image visible.

To check account changes, rename the demo vehicle, then record signing out from Settings and signing back in with Try Demo without terminating the app. Step through both transitions. Settings must give way directly to sign-in. The next dashboard must show loading cards until discovery and the new readings settle. Neither the previous name nor the previous map may appear, even if the VIN is unchanged. With Reduce Motion enabled, both transitions should switch in place.

To check tab transitions, record the light-mode demo in portrait on an iPhone 18 Pro with `xcrun simctl io "$UDID" recordVideo tabs.mp4`. Start on Status, visit Specs, Settings, Status, Settings, Specs, Status, then Settings. Stop recording and run `node ../experiments/TabFrames.mjs tabs.mp4` with ffmpeg installed. The check looks for frames with no dark pixels between the bars. Watch the video as well to check for stale content or incorrect tab selection.

To check control availability, use only the stopped, locked demo vehicle. Capture the Status accessibility tree with climate off and on. With the same scroll position throughout the command, capture Unlock during submission, after acceptance while “Unlocking” is still visible, and after “Unlocked” appears. Repeat for Start through the switch to Stop. The check reads the eight captures and sends no commands.

```sh
node ../experiments/StatusControls.mjs off.json on.json unlock-sending.json unlock-waiting.json unlocked.json start-sending.json start-waiting.json started.json
```

To check synchronization, start the demo engine and confirm Lock while “Starting” is still visible. “Locking” should join the same rhythm within 200 ms. As each command settles, only its own label should return to full opacity. Repeat while switching tabs, then with Reduce Motion enabled. Both pending words should remain legible and still with Reduce Motion on.

To check command colors on an unfolded Duo, keep the entire demo control grid visible. Capture the idle accessibility tree, then open the Unlock confirmation. Record from the confirmation through the “Unlocked” reading with the scroll position fixed. Repeat for Lock and Start. The frame check distinguishes a tinted symbol from a tint covering the tile.

```sh
axe describe-ui --udid "$UDID" > controls.json
# Open the confirmation, start recording, then confirm the demo command
axe record-video --udid "$UDID" --fps 20 --scale 0.5 --output command.mp4
node ../experiments/CommandTiles.mjs controls.json command.mp4
```

To check Status geometry, use the stopped demo vehicle in light mode. Select Loading in Developer Tools → Data State and return to the top of Status for the screenshot. Switch back to Live and return to the same position for the accessibility tree. Repeat on the phone and across Duo postures, including both rotation directions. The loading controls are inert, so the check compares their rendered edges with the live controls’ accessibility frames.

```sh
directory=$(mktemp -d)
axe screenshot --udid "$UDID" --output "$directory/status-loading.png"
# Switch to Live and return to Status
axe describe-ui --udid "$UDID" > "$directory/status-live.json"
xcrun swift ../experiments/StatusSkeleton.swift "$directory/status-live.json" "$directory/status-loading.png"
```

Check the rendered Settings groups on both displays and in both appearances. With Maps App and Name fully visible, capture the accessibility tree and screenshot together. The check uses each button’s bounds to compare its corners against the surrounding page and the row fill. Repeat while holding a row to check the highlight.

```sh
directory=$(mktemp -d)
axe describe-ui --udid "$UDID" > "$directory/settings.json"
axe screenshot --udid "$UDID" --output "$directory/settings.png"
xcrun swift ../experiments/SettingsCorners.swift "$directory/settings.json" "$directory/settings.png"
```

To compare pressed separators on iPhone, capture the Data State row in Settings and a middle row of a plain UIKit `UITableView(style: .insetGrouped)` on the same runtime. Use matching appearances and left-to-right portrait layouts. Both rows need visible inset separators above and below. Save each capture as `<prefix>.json` (AXe), `<prefix>.png` (at rest) and `<prefix>-held.png` (during the press, without scrolling). Compare both light and dark appearances. The reference row’s accessibility identifier is the second argument after `--highlight`.

```sh
xcrun swift ../experiments/SettingsCorners.swift --highlight "$directory/uikit" "$referenceRowID" "$directory/lexy"
```

In Login Flow, drag the email, password and verification keyboards down partway and reverse direction, then drag each offscreen. The keyboard should follow the drag. Record a wrong password and a code resend. Step through the first frames of each notice and check that the icon and text keep their positions relative to the card.

Open Session with a saved log. Check that the summary reserves a line for each value and that Copy Log stays in place when single-line values arrive. Long values can wrap.

Exercise Vehicle Name, the signed-out screen and the Login Flow preview with the software keyboard visible. Type a draft name before folding. In each form capture the same edit with AXe when flat, in book mode, folded and on a tabletop. Include a direct flat-to-folded transition. After the keyboard settles, Save, Sign In and Verify must be fully visible. Repeat the verification captures after Resend Code. The new code notice must clear the Done accessory above the number pad. Tap Back from the code screen, choose another method, and check that only the new choice reopens the code screen. Use synthetic data and keep the captures local.

Run the check from `exact/lexy` with `name`, `login` (credentials) or `code` (verification). The first command below captures one posture. Repeat it for the other three with the corresponding file names.

```sh
axe describe-ui --udid "$UDID" > "$directory/flat.json"
node ../experiments/DuoForms.mjs name "$directory/flat.json" "$directory/book.json" "$directory/folded.json" "$directory/tabletop.json"
```

For the keyboard and Back transitions, use Login Flow’s Email or SMS preview with a fixed posture and the English software keyboard. Capture the accessibility tree after typing a synthetic email, pressing Next, typing a synthetic password, choosing Email after Go, returning with Back, choosing Text message, and submitting a sample code with Done. Wait for the method buttons to become available after Back.

```sh
node ../experiments/SignIn.mjs email.json next.json password.json code.json back.json text.json done.json
```

Sign out of the demo and relaunch while signed out. Check that the credentials appear both times. In Login Flow, try Network Failure on a tabletop. When the keyboard dismisses, Sign In and the error should stay above the hinge.

On the folded Duo, swipe horizontally on each tab. The title and cards should stay aligned. Open More controls and Doors & Windows, unfold the phone, fold it again and repeat the swipes. Verify that Last Parked still pans, that the map action clears the bottom edge and that the side controls remain accessible. Switch appearance with the app open and check the other tabs too.

UIKit supplies the content margins and vertical insets. Keep native alerts outside scroll views. The host includes the unwrapped text of hidden dialogs in the scrollable area, which can make a vertical page scroll sideways.

Performance shows the time from process start or a route change reaching UIKit to the next display link callback. The launch median uses the samples available from the past week. The device keeps up to 200 recent samples. Clear hides the samples recorded so far. These timings do not establish presentation time or time to interactivity. There is no upload to Observe.

Live sign-in and vehicle commands still need device verification. After discovery, iOS starts the status, tire, climate, spec and eligible engine and subscription GETs together. After a wake request it starts status and tires together, including climate for a dashboard refresh. Ibex processes their answers in order. Other native calls share the same serial queue. Long presses copy a whole value. The app runs its bundled plan. Enabling updates requires a signed Exact3 root and compatible metadata in `lexy/delivery.json`. The Exact update key in `app.json` alone cannot establish that root.

`experiments/median.ibx.ts` isolates a metrics calculation that passes `ibex3c --ibx --verify` and `ibex3c --ibx --test --fast`. The app uses regular TypeScript compiled to `app.ibc`. The standalone `.ibx.ts` compiler requires explicit file extensions (`IBX1015`). Even with those paths, it fails to recognize the exported `OAuthError` class (`IBX1017`) and the destructured `subscriptions` binding (`IBX1024`).

## Frame Health

Lexy opts in with `"frame_health": {"mode": "core"}` in `lexy/app.json`. To compile it out, remove `frame_health` or set its mode to `"off"` and rebuild. This removes the menu, observer, chart, recorder and presentation probe.

On iOS 18 or later, tap with four fingers. Choose “Show Frame Health” for a draggable chart of peak work and updates past their deadline. Tap the chart to pause or hide it. Sampling stops when the chart is paused or hidden unless a recording is running.

Choose “Record Frames” to record with or without the chart. On an unfolded Duo, scroll to the bottom of Status, overscroll and release. Use the same menu to stop. “Share Last Recording” exports the JSON file. “Copy Last Recording” can shorten a large report. Look for `status-scroll` in `motion.rows` and `bounce` in `byPhase`. A gap tagged `rate` can reflect the adaptive display rate. The Metal probe runs only on devices. The report contains UIKit update timings, revision application and a layer inventory. It omits the previous runtime’s journal and per-phase engine timings.

## App structure

Lexy's Exact app lives in [`lexy/`](lexy/) and targets iOS.
It is separate from the Expo app at the repository root.

Contract owns the screens, sign-in flow, vehicle state, commands, and refresh
policy. TypeScript handles HTTP and response decoding; the bundled [OAuth module](lexy/oauth/)
keeps the Lexus session.
The Swift module provides MapKit, geocoding, maps-app links, and haptics.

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
| `lexy/app.ts` | Ibex entry points and grants |
| `lexy/data.ts` | Session state, requests, caching and response decoding |
| `lexy/services.ts` | Keychain, SQLite, HTTP and UIKit calls |
| `lexy/demo.ts` | Local demo server and sign-in previews |
| `lexy/modules/apple/Lexy.swift` | Native module |

## Demo and checks

"Try Demo" uses a local Lexus server, so no account or remote vehicle
is needed. Vehicle reads take about a second; commands take about three seconds
to appear in the next vehicle report. This exercises loading and reconciliation.
Its access tokens last an hour of the app's clock, after which its gateway
answers 403, as Lexus's does. Token refreshes take about a second, and the server
refuses a refresh token it has already seen spent, as Lexus does, so a lost
rotation signs the demo out.
The Login Flow developer tool also uses local responses.

In the simulated sign-in flow, any email and password are accepted except the
password `wrong`. Any code except `000000` is accepted.

The checks cover sign-in and preview isolation, token refresh and sign-out, the session log, demo mode, malformed responses, sparse closure
snapshots, maps preferences, and concurrent reads. Screen specs live in
[`../specs/`](../specs/); `specs/mirror.test.ts` checks their route coverage.

## Runtime rules

- A pending resource keeps its last answer, which may be displayed. An
  authenticated request is sent with the access token the session holds; when
  the gateway refuses it, the read waits for the refresh in flight or starts
  one.
- A failed or malformed response preserves the last valid vehicle, telemetry,
  engine state and climate settings. A valid empty vehicle list is a separate result.
- Every refresh reads the climate settings with the status: a sign-in, a
  launch, a return to the app and a pull. A refresh that asks the car to
  report reads them once it has asked. The polls that confirm a lock read
  status and tires together and skip climate.
- Lexy's OAuth module keeps the Lexus session (Exact LLP 1146 D5, D8, D9).
  Lexy answers the sign-in tree with its own screens and sends the
  authorization request with the tree's SSO token. The package exchanges the
  code with PKCE, checks the ID token, and renews the access token one refresh
  at a time, keeping each rotated refresh token. It renews and retries a read
  the gateway refuses with 403 or 401. At sign-out it asks Lexus to revoke the
  refresh token, and it forgets the session whether or not Lexus answers. The
  session log records the package's events.
- A token the gateway refuses right after the renewal that issued it is not
  renewed again until the gateway's `Date` says it has expired or, its expiry
  unknown, until a minute has passed since that refusal; until then, reads
  fail with the refusal (LLP 1146 D9). A refusal without a `Date` renews as any
  other does.
- A refresh's POST runs to its end even when Exact lets go of the answer that
  sent it, as a browser's request does, and what its reply's turn writes to
  the store stands (LLP 1146 D2). On iOS, Exact asks for background time while
  a refresh is in flight; the system may end that time first.
- A failed refresh keeps the session, unless Lexus refuses the refresh token,
  sends an OpenID Connect sign-in-again error, or sends a refreshed ID token
  that fails its checks. Those end the session and empty the vehicle data.
  A refresh Lexus refuses with a timeout (408) or a rate limit (429) fails the
  read with that status. When Lexus refuses a refresh with another 4xx reply,
  the read fails with 401, as it does when the gateway refuses the renewed
  token; Status and Specs then keep the vehicle data and show a banner that
  offers Sign Out until a read succeeds. Lexus's token endpoint sends such a
  refusal, a 403 that is not an OAuth reply, while the phone is in another
  region.
- A command is confirmed only by a newer vehicle report that agrees with it.
  An older matching reading does not confirm a later command.
- Sparse snapshots retain older window and opening readings with their original
  timestamps. Another VIN starts a separate history.
- Responses must match Contract's declared shapes. Keep decoding at the I/O
  boundary and state decisions in Contract.

## Local device builds

Run the following from the repository root with the pinned Bun on `PATH`, Rust and Xcode installed, and the distribution identity available in the unlocked signing keychain. Set `EXACT_IDENTITY` to the identity fingerprint, `EXACT_PROFILE` to the ad hoc provisioning profile path and `EXACT_CI_BUILD_NUMBER` to a build number newer than the installed app.

```sh
bash exact/ci/ios.sh toolchain
bash exact/ci/ios.sh deps
bash exact/ci/ios.sh archive
```

The first two phases prepare the toolchain and pinned checkout. Repeat the dependency phase when the pin changes. The archive phase writes [`Lexy.ipa`](lexy/dist/Lexy.ipa) for `app.ide.lexy`. It installs over the Expo app. The simulator has a separate container.

The older Cargo targets, macOS driver and browser fixtures use Exact 2. They are outside the Exact3 iOS build and check commands above.
