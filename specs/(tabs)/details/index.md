# Vehicle specs

## Route & implementations

`/(tabs)/details` (`src/app/(tabs)/details/index.tsx` → `src/screens/details-screen.tsx`) ·
iOS ✅ · Android —

## Purpose

The car's spec sheet: who the vehicle is, which remote actions it will accept, and which connected
services are on the account. Everything here changes on the timescale of ownership rather than
minutes, so unlike Status this screen is read-only — there is nothing to command and nothing to
pull-refresh.

## Data

- `useVehicleScreen()` (`src/hooks/use-vehicle-screen.tsx`) — the scaffolding shared with the Status
  screen: the vehicle (real or placeholder), the redaction reason, the status banner, the
  full-screen error, and the dev-build skeleton toggle. Both screens derive loading, offline, and
  error states from this one place, so they cannot disagree about them.
- `useIsAutoRefreshing()` (`src/hooks/use-vehicle-auto-refresh.ts`) — whether the tab layout's
  refresh policy is currently re-reading vehicle data.
- The identity and spec fields, the capability list, and the subscription list all come from the
  vehicle *profile* half of the vehicle query (`src/data/vehicle.ts`), which loads and refreshes
  separately from — and far less often than — the live status.
- Subscriptions reach the screen already flattened to `{ name, status, active, trial, expires }` by
  `summarizeSubscriptions` (`src/data/subscriptions.ts`), which collapses the paid, trial, and
  complimentary buckets of the Lexus vehicle-subscriptions read into one list. `active` is true only
  when the server reports the status ACTIVE; `expires` is a formatted "Month YYYY" and is absent for
  a service with no end date.

## Structure

1. **Status banner** — the shared offline / couldn't-refresh banner, when either applies.
2. **VEHICLE** — one card of label/value rows, in order: VIN, Model Code, Exterior, Trim, Region,
   Telematics, Head Unit, Fuel Type, Transmission, Drivetrain, Built, In Service. Values are
   selectable and set in tabular figures so they line up.
3. **REMOTE CAPABILITIES** — one icon-and-label cell per capability the vehicle reports, laid out
   two to a row. Display only: this section says what the car can do, it does not do it.
4. **CONNECTED SERVICES** — rendered only when the subscription list is non-empty. One row per
   service: the name, and beneath it "Trial expires <date>" for a trial with an end date, "Expires
   <date>" for a paid or complimentary service with one, plain "Trial" for a trial without one, and
   nothing at all otherwise. The status word sits at the trailing edge, green when the service is
   active and muted otherwise — never red, since an ended service is not an error. The card's last
   row is a centered link, "Manage your subscriptions in the Lexus app".
5. **Refreshing note** — "Refreshing…" with a spinner, floating over the content (displacing
   nothing) while an unprompted refresh runs, and fading out when it lands.

## States

- **First load** — the real content tree renders placeholder data drawn as neutral bars, so the
  skeleton is the actual layout and nothing moves when data arrives. It pulses while a fetch is in
  flight, and holds still when the app is offline with nothing cached, where nothing is on its way.
- **Offline with cached data** — "You're offline / Showing the latest data we saved." above the real
  content.
- **Offline with nothing cached** — the same banner, worded "Reconnect to see your vehicle.", above
  a still-redacted tree; the data can still arrive on its own once the network returns.
- **Refresh failed with cached data** — a "Couldn't refresh" banner naming the failure in plain
  words, above the last data saved.
- **Load failed with nothing cached** — a full-screen error with a Retry that re-reads both halves
  of the vehicle query. An account with no vehicle enrolled gets its own empty state rather than the
  generic error. The header keeps the "Specs" title in both cases.
- **No subscriptions** — the Connected Services section is omitted entirely rather than shown empty.
- There is no pull-to-refresh here; the floating note is the only sign that data is being re-read.

## Interactions

- "Manage your subscriptions in the Lexus app" hands off to the Lexus app's shop tab, or to the
  app's store listing when it isn't installed (`src/data/lexus-app.ts` opens a universal link on the
  Lexus associated domain, which redirects to the store when the app is absent; a direct store URL
  is the fallback if that link can't be opened at all). Fires a light impact haptic.
- Spec values and service names can be long-pressed to copy.
- Dev and internal preview builds only: a header-right control that pins the loading skeleton on
  screen, for inspecting that exact state.

## Platform notes

- On iOS, Vehicle and Connected Services use the system separator color and one display pixel per line. Layout and painting use the same hairline width. The last vehicle row has no line. The final service has one above the subscriptions button.

- Exact3 iOS uses the primary label color for an active subscription. The written status carries the meaning in either appearance.

- Exact keeps cached subscriptions visible while refreshing. A successful empty list is a known result. Only a missing result needs placeholders during a read.

- When Exact keeps a session that Lexus refused, as Status's Platform notes describe, and the refused read is the vehicle list, Specs shows Status's "Lexus didn’t accept your sign-in" banner, with its Sign Out and confirmation, or, with nothing cached, the full-screen "Vehicle data unavailable" state with the same cause. The banner stays while Lexy reads the vehicle list again, and leaves once that read succeeds.

- Exact gives connectivity one second to settle after the app returns from the background. Offline banners stay hidden during that app-wide window; an outage during ordinary foreground use is shown immediately. Switching tabs does not restart the window, and returning from the background starts a new window even when the previous one was unfinished. Cold launch has no extra connectivity delay. A refresh-failure or refused-session banner appears after its condition persists for one continuous visible second while the app is in the foreground, independent of which tab is selected; once confirmed, the banner stays mounted in place across tab switches and modal sheets without hiding or re-animating. Banners that appear with a screen's initial layout, or appear or leave while their tab is offscreen, settle without enter, exit, or body-glide animations. A read in flight leaves a refresh-failure banner in place; only its answer changes it. A failure that the last launch kept, which the screen shows until this launch's read answers, raises no banner. Recovery cancels a pending warning or starts dismissing a visible one immediately. The window does not delay full-screen load errors.

- The Specs grid and its loading placeholders keep 16 points of bottom padding below the taller column, above UIKit's automatic bottom safe-area inset. Only the centered error and no-vehicle states fill the viewport.

- Exact section titles are level-2 headings in the platform headline style.

- Exact draws the capability icons in the accent's red as a colour of their own, which stays red behind a sheet or an alert: they say what the car can do and are not controls.

- On Exact3 iOS, vehicle and subscription placeholders pulse together while loading. With Reduce Motion on they stay at full opacity.

- While the first requests are pending, Exact reserves one line of the value’s text style in each vehicle row. Connected Services reserves three two-line rows and space for the subscription button. The card fits the actual service count and any wrapped text when data arrives. Cached values stay visible during refreshes. Offline placeholders remain still.

- On wide displays, Exact puts vehicle details in the leading column and capabilities and connected services in the trailing column. The columns scroll together within UIKit’s layout margins. On a flat display they share the width equally, with the same spacing between columns as between rows. In book mode each column fills its panel up to the edge of UIKit’s reserved hinge area, which includes the inner margins. On the inner display the columns animate between flat and book layouts unless Reduce Motion is on.

- While its Try again or Check again is out, Exact keeps the full-screen failed-load or no-vehicle state on screen with the button disabled until the answer lands, rather than swapping in the loading layout for the length of the request.

- Exact animates its banners (offline and "Couldn't refresh") as they come and go. A banner lies under the content, which glides down on a spring to uncover it as it fades in; leaving, it fades out under the content as the content glides back over its place. With Reduce Motion a banner only fades, and the content moves at once.

- In Developer mode, Exact adds a technical line under a failed read's banner or full-screen message: the read (Vehicle list), then its HTTP status and Lexus's own words. When no HTTP status came back, the line says why instead of showing one: "network error, no HTTP reply" when the request got no reply, or the error alone when Lexy could not use the reply.

| Concern | iOS | Android |
| --- | --- | --- |
| Capability icons | The vehicle data carries SF Symbol names (`Capability.symbol`) | — needs a symbol-to-platform-icon mapping, since the names come from shared data |
| Redacted skeleton | A React Native analog of SwiftUI's `.redacted(reason:)`, because this tree lives on the RN side of a host view | — |
| Lexus app handoff | Universal link, falling back to the iOS App Store listing | — needs the Play Store equivalent |
