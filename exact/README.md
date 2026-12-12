# Lexy on Exact3

Use the `lexy-ios` branch of `expo/exact3` at `9bf82c25` in a sibling checkout, or set `EXACT3` to its absolute path. Build the tools in the Exact3 checkout.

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

The checks build the Contract plan and TypeScript bytecode and exercise sign-in, cookie isolation and HTTP handling with synthetic responses. The simulator build prints a signed bundle path. The device build prints an unsigned bundle path. The EAS `exact` profile builds that bundle with the engine pinned in `ci/pins.sh`, compiles the app icon and signs the archive with the Lexy ad hoc provisioning profile.

On a dedicated simulator, install the simulator bundle with `xcrun simctl install <UDID> <bundle>`. Launch with `xcrun simctl launch <UDID> org.exact.skeleton.lexy.release`, then run `xcrun simctl openurl <UDID> lexy://developer` and select “Try Demo”. Check Status, Last Parked, Specs and Settings. Unfold the Duo, scroll to the bottom of Status and release after overscrolling. The footer should settle above the bottom edge and show relative times.

UIKit adjusts the full-window scroller’s vertical insets. Explicit safe-area padding participates in layout where the screen reads it, including the map header.

Performance shows the time from process start or a route change reaching UIKit to the next display link callback. The launch median uses the samples available from the past week. The device keeps up to 200 recent samples. Clear hides the samples recorded so far. These timings do not establish presentation time or time to interactivity. There is no upload to Observe.

Live sign-in and vehicle commands still need device verification. Native requests share a serial queue. Long presses copy a whole value. The app runs its bundled plan. Enabling updates requires a signed Exact3 root and compatible metadata in `lexy/delivery.json`. The Exact update key in `app.json` alone cannot establish that root.

`experiments/median.ibx.ts` isolates a metrics calculation that passes `ibex3c --ibx --verify` and `ibex3c --ibx --test --fast`. The app uses regular TypeScript compiled to `app.ibc`. The standalone `.ibx.ts` compiler requires explicit file extensions (`IBX1015`). Even with those paths, it fails to recognize the exported `OAuthError` class (`IBX1017`) and the destructured `subscriptions` binding (`IBX1024`).

### Frame Health

Lexy opts in with `"frame_health": {"mode": "core"}` in `lexy/app.json`. To compile it out, remove `frame_health` or set its mode to `"off"` and rebuild. This removes the menu, observer, chart, recorder and presentation probe.

On iOS 18 or later, tap with four fingers. Choose “Show Frame Health” for a draggable chart of peak work and updates past their deadline. Tap the chart to pause or hide it. Sampling stops when the chart is paused or hidden unless a recording is running.

Choose “Record Frames” to record with or without the chart. On an unfolded Duo, scroll to the bottom of Status, overscroll and release. Use the same menu to stop. “Share Last Recording” exports the JSON file. “Copy Last Recording” can shorten a large report. Look for `status-scroll` in `motion.rows` and `bounce` in `byPhase`. A gap tagged `rate` can reflect the adaptive display rate. The Metal probe runs only on devices. The report contains UIKit update timings, revision application and a layer inventory. It omits the previous runtime’s journal and per-phase engine timings.

## Exact on main

Lexy's Exact app lives in [`lexy/`](lexy/) with native iOS and browser builds.
It is separate from the Expo app at the repository root.

Contract owns the screens, sign-in flow, vehicle state, commands, and refresh
policy. TypeScript handles HTTP and response decoding; Exact's `@exact/oauth`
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
| `lexy/developer.contract` | Developer tools, Observe metrics and the session log |
| `lexy/map.contract` | Last Parked sheet |
| `lexy/app.ts` | I/O and response decoding |
| `lexy/demo.ts` | Local demo server and sign-in previews |
| `lexy/modules/apple/Lexy.swift` | Native module |

## Build

Use the Bun and Exact revisions in [`ci/pins.sh`](ci/pins.sh), the Rust toolchain
in [`lexy/rust-toolchain.toml`](lexy/rust-toolchain.toml), and Xcode 27.1 release.
Exact and Lexy must be sibling checkouts: the app's Cargo paths point to
`../../../exact`. The build uses Exact's pinned Hermes bundles.
Run `bun install --frozen-lockfile` in the Exact checkout first, then in
`exact/lexy`, which resolves `@exact/oauth` from that checkout; run it there
again after the Exact checkout changes.

Build a simulator app without installing or launching it:

```sh
cd exact/lexy
DEVELOPER_DIR=/Applications/Xcode-27.1.app/Contents/Developer \
  RUSTC_WRAPPER= bun exact.mjs ios --no-install
```

Use an iPhone Duo simulator with iOS 27.1. Other iPhones use iOS 27.0 or newer;
the 27.1 runtime supports only Duo. `--sim` selects a simulator when running
or driving the app.

The local `exact.mjs` supports `ios`, `mac`, `web`, `web-build`, and `update`.
For other commands, call the pinned checkout's CLI from `exact/lexy`:

```sh
RUSTC_WRAPPER= bun ../../../exact/scripts/exact.mjs contract build app.contract --json --errors-only
RUSTC_WRAPPER= bun ../../../exact/scripts/exact.mjs contract types --check app.contract
```

## Demo and inspection

Lexy enables Exact's bounded frame-health counters from launch in development
and release builds (`frame_health.mode` is `"core"` in `lexy/app.json`). On iOS,
open the four-finger developer menu and choose **Frame Health** to show the
card. Its Details and Share controls expose the readings; closing the card
leaves the core counters enabled. Rebuild the native app after changing this
policy.

The same menu's **Record Frames** records every frame until it is chosen again,
including each scroll's drag and glide, and shares the trace. A device build
links only the Exact features the app calls, and Lexy calls no recording, so
`lexy/app.json` links it by name (`"link": ["traces"]`); without that, ad hoc
builds have no Record Frames.

"Explore the Demo" uses a local Lexus server, so no account or remote vehicle
is needed. Vehicle reads take about a second; commands take about three seconds
to appear in the next vehicle report. This exercises loading and reconciliation.
Its access tokens last an hour of the app's clock, after which its gateway
answers 403, as Lexus's does. Token refreshes take about a second, and the server
refuses a refresh token it has already seen spent, as Lexus does, so a lost
rotation signs the demo out.
The Login Flow developer tool also uses local responses.

In the simulated sign-in flow, any email and password are accepted except the
password `wrong`. Any code except `000000` is accepted.

Drive the app with Exact's agent from `exact/lexy`:

```sh
EXACT_APP_DIR="$PWD" RUSTC_WRAPPER= bun ../../../exact/scripts/agent.mjs ios tree
```

Use `testId` values to target controls. Use platform touch delivery when verifying
native hit testing or gestures; invoking an authored handler alone does not
establish that the native control receives a tap.

## Checks

Run these from the repository root. The checks use a fake network and in-memory
storage; persistence checks execute real SQLite statements:

```sh
bun exact/lexy/auth.check.ts
bun exact/lexy/session.check.ts
bun exact/lexy/session-log.check.ts
bun exact/lexy/data-flow.check.ts
bun exact/lexy/closures.check.ts
bun exact/lexy/maps-preference.check.ts
bun exact/lexy/independent-reads.check.ts
bun exact/lexy/demo.check.ts
```

They cover sign-in and preview isolation, token refresh and sign-out, the session log, demo mode, malformed responses, sparse closure
snapshots, maps preferences, and concurrent reads. Screen specs live in
[`../specs/`](../specs/); `specs/mirror.test.ts` checks their route coverage.

The sign-in check drives Login Flow's mock tree and the demo, so it sends no Lexus requests. Build the macOS development app first (`bun exact.mjs mac` in `exact/lexy`), then run `bun exact/lexy/sign-in.check.ts` from the repository root. It checks that the screen a step leaves keeps its disabled controls and its spinner while it slides away, then turns idle; that Resend Code shows its notice where the code comes without a method choice; that a refused password or code enables the controls again at once; that a sign-in reads the climate settings again after it asks the car to report; and that a climate change saved before then shows over the older reading and is let go once that read lands.

The screen checks use the real Status and Performance components with fixture data and no Lexus requests, and drive the app's demo. Build the iOS development app first, then run `EXACT_SIM=<test-simulator-udid> bun exact/lexy/screens.check.ts` from the repository root. The checks cover disabled remote controls, a climate error waiting behind a command confirmation, loading and error messages, the phone and unfolded Performance lists, row identity when a launch mark arrives earlier than an existing mark, the developer panes' safe areas and header collapse, that UIKit gives no scroller a sideways range (every one scrolls only down, and on an unfolded iPhone Duo the tab bar's side rail must not become a sideways inset), and when the offline and refresh warnings appear. On an iPhone Duo the run first opens the hinge, because UIKit arranges the panes from the physical window scene, and the developer-pane check covers the unfolded panes; name another iPhone in `EXACT_PHONE_SIM` to check the phone width as well, where the large title collapses.

The Performance screen is UIKit's inset grouped list, whose cells draw each section's card and resize with the window as a fold animates it. Exact builds such a list whole, so every metric's row exists while the screen is open. The [Performance list benchmark](test-support/performance-list-benchmark.json) measured that cost for a plain list: it compares an eager list with a viewport list on an iOS 27.1 Duo simulator at 390×844 with 200 navigation metrics. It uses one warm-up pair and five alternating measured pairs. Values are medians with interquartile ranges in parentheses.

| Metric | Eager list | Viewport list |
| --- | --- | --- |
| Open time (ms) | 260 (250–305) | 111 (106–132) |
| Process CPU time (ms) | 260 (220–260) | 60 (60–80) |
| Resident-memory growth (MiB) | 60.2 (59.8–60.3) | 35.9 (34.8–36.0) |
| Navigation rows constructed for the first viewport and preload | 200 | 17 |

CPU measurements have 10 ms resolution. Recorded one-minute load averages span 166–207. The artifact identifies the source revisions; these fixture results do not establish current-build timings, phone timings or render-server memory use.

## Runtime rules

- A pending resource keeps its last answer, which may be displayed. An
  authenticated request is sent with the access token the session holds; when
  the gateway refuses it, the read waits for the refresh in flight or starts
  one.
- A failed or malformed response preserves the last valid vehicle, telemetry
  and climate settings. A valid empty vehicle list is a separate result.
- Every refresh reads the climate settings with the status: a sign-in, a
  launch, a return to the app and a pull. A refresh that asks the car to
  report reads them once it has asked. The polls that confirm a lock read
  only the status.
- Exact's `@exact/oauth` keeps the Lexus session (Exact LLP 1146 D5, D8, D9).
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

## Device builds

The simulator app uses `app.ide.lexy.exact`. Ad hoc device builds use
`app.ide.lexy` and install over the Expo app. Set both `app.json`'s `app.id` and
`app.ts`'s `appId` in the build's checkout, and use a newer build number than the
installed version.
Regenerate `exact-version.contract` so Settings shows the matching version and
Exact revision.

With an ad hoc distribution identity and provisioning profile available:

```sh
EXACT_VERSION=1.0.1 EXACT_BUILD_NUMBER=<build-number> \
  EXACT_IDENTITY=<certificate-sha1> EXACT_PROFILE=<profile-path> \
  EXACT_UPDATE_GENESIS=1 bun exact.mjs ios --device --archive Lexy.ipa
```

Because `app.json` names an iOS update store, Exact archives the app only for an
update stream: `EXACT_UPDATE_GENESIS=1` starts a new one, as the Expo build does.

Serve the IPA and its installation manifest over HTTPS. Fetch signing credentials
through EAS credentials; never put private signing material in the repository.

EAS's `exact` profile runs [`.eas/build/exact.yml`](../.eas/build/exact.yml) through
[`ci/ios.sh`](ci/ios.sh). The manual workflow builds the pinned Exact revision,
provisions Hermes, signs with the ad hoc credentials, and produces the IPA as
its build artifact, which the build's page on expo.dev installs on the
registered devices:

```sh
eas workflow:run .eas/workflows/build-exact.yml
```

For a local CI-style build, run `ci/ios.sh` phases `toolchain`, `deps`, `hermes`,
and `archive` from this directory, supplying `EXACT_IDENTITY` and `EXACT_PROFILE`
for signing and `EXACT_UPDATE_GENESIS=1`. The script lists the remaining phases
and their inputs.
