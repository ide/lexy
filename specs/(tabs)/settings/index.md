# Settings

## Route & implementations

`/(tabs)/settings` (`src/app/(tabs)/settings/index.tsx` → `src/screens/settings-screen.tsx`) ·
iOS ✅ · Android ✅

## Purpose

The settings root: where the user picks which navigation app the vehicle location hands off to,
renames the car, ends the session, and reads what build they are running. In development and
internal preview builds it also carries the entry points to the developer tools.

## Data

- `SHOW_DEV_TOOLS` (`src/constants/build-channel.ts`) — true in local development and in builds on
  the "preview" update channel, false in production. Gates the entire Developer Tools section.
- `useMapsProvider()` — the resolved and saved navigation app, plus the chooser to present.
  `describeMapsProviderChoice()` turns those into the row's subtitle.
- `useVehicleProfile()` — the vehicle's nickname for the Name row.
- `describeAppVersion()` (`src/updates/app-version.ts`) — fed the marketing version, the binary's
  build number, and the running update's identity. It produces one line naming both the installed
  binary and the JavaScript it is running, e.g. "1.0.0 (24) (0226b150)", with "embedded" in place of
  an update id when the built-in bundle is running and "development" when the build has no update
  runtime at all. It also produces the emergency-launch sentence below.
- `useAuth().signOut`.

## Structure

1. **DEVELOPER TOOLS** — present only when `SHOW_DEV_TOOLS`, with a row for each screen it pushes:
   - Updates — "Expo Updates status, controls, and activity log."
   - Data State — "Force loading, offline, error, and empty states."
   - Login Flow — "Walk the sign-in screens without signing out."
   - Expo Services — "Open this project's Expo dashboard."
2. **MAPS** (iOS only — see Platform notes) — a single "Maps App" row whose subtitle is the current choice: the saved app's name,
   the sole installed app's name when there is nothing saved, "Not set" while more than one is
   installed and none chosen, or "Unavailable" when no supported maps app is installed. The resolved
   provider sits under the title rather than in a trailing column, so long app names and large text
   sizes have the full width. Footer: "The app used to open your vehicle's location for directions."
3. **VEHICLE** — a "Name" row whose subtitle is the vehicle's nickname; it pushes the rename screen.
   The name lives here rather than on the specs screen because it is the one identity field that is
   editable, and editing it writes to the Lexus account, not to the car.
4. **LEXUS ACCOUNT** — a full-width, destructive "Sign Out".
5. **ABOUT** — a "Version" row carrying the combined version string, selectable so a long press
   offers Copy. When the app fell back to its built-in bundle because an update failed to launch, a
   warning line follows the card: "Lexy couldn't run its latest update and is using the version
   built into this app." Nothing else on screen would reveal that — the app looks entirely normal
   running older code than it downloaded.

## States

- **Production build** — no Developer Tools section at all.
- **Vehicle name not yet known** (profile loading, or no vehicle on the account) — the Name row
  leaves the value blank in Exact. The row stays unavailable until there is a vehicle to rename.
- **No supported maps app installed** — the Maps row reads "Unavailable" and tapping it explains
  what to install instead of offering a chooser.
- **Sign-out failure** — clearing the stored session is best-effort; on failure nothing changes, the
  user stays signed in, and the row can be tapped again. Exact also says so in an alert.

## Interactions

- **Maps App** — presents the chooser when several supported apps are installed, saving the pick;
  presents an explanatory alert when none are. In Exact, the chooser is a UIKit
  action sheet [anchored to the tapped row](https://developer.apple.com/documentation/uikit/uipopoverpresentationcontroller/sourcerect).
  UIKit keeps the arrow aligned with the row as the display changes size.
- **Name** — pushes `/settings/vehicle-name`.
- **Sign Out** — clears the stored session and the query cache; the root layout's auth guard then
  swaps to the sign-in screen. Exact goes directly from Settings to sign-in without showing Status. Signing out also resets changes to the demo vehicle.
- **Version** — long-press the value and choose "Copy" to copy the whole version string. In Exact, both version values use the [edit menu](https://developer.apple.com/documentation/uikit/uieditmenuinteraction). The value stays in place while the menu is open.
- Short Settings pages support vertical rubber-banding. UIKit handles the drag and the return to rest, and supplies its default inset-grouped bottom spacing above the automatic scroll inset.
- **Developer Tools rows** — push `/settings/updates`, `/settings/data-state`, `/settings/login`,
  and `/settings/eas` respectively.

## Platform notes

- In Exact, Performance shows timings that the app takes on the device, and holding the launch time offers Copy for a full report. Updates names the bundled build and where it was installed from. This build does not upload to Observe and does not update over the air.

- In Exact, each Settings group keeps its rounded outline while a row is pressed. Rows within a group meet at straight dividers.
- Exact section titles are level-2 headings in the platform headline style.

- Exact presents a native confirmation alert before signing out. "Cancel" keeps the session; the destructive "Sign Out" action ends it, and also asks Lexus to revoke the refresh token, which the Expo app does not; the session ends whether or not Lexus answers. Sign Out is its card's cell, so a press grays the whole row as a UIKit cell's does, not only the label.
- Exact uses UIKit inset-grouped tables for Settings, Data State, Session and Expo Services. UIKit controls the insets, separators, accessories and selection feedback. The lists keep their full width on a fold. In book mode Sign Out and Copy Log align their symbol and title to the leading edge. The full row remains tappable. The labels slide when the posture changes unless Reduce Motion is on.
- In Exact, an alert says when a setting, a copy, a link or Clear did not go through, and the screen shows again what the device has.
- In Exact, dragging from the Maps App row scrolls the list without opening the chooser. A tap opens the chooser. Choosing an app shows the selection immediately while Lexy saves the preference.
- In Exact, Performance has Clear beside its title. On wide displays, it shows This Launch on the leading side and Median and Screens on the trailing side. A flat display has a 16-point gutter. In book mode each column follows its panel’s inner edge. Narrow and tabletop layouts stack the sections.
- Exact's Performance screen offers a native Copy menu when the launch TTI cell is long-pressed, without text selection. Copy includes the timestamp, value, phases, and all diagnostic lines.
- Exact's Developer Tools add a Session row, which pushes `/settings/session`. Copy Log is visible from the start and disabled until there are events to copy. When events arrive after presentation, the table inserts the log section below the action. Session values reserve one line beneath each label while the log loads and can wrap onto more lines for long dates. The screen shows whether the app is signed in, when the access token expires, the last sign-in, and the refreshes since it, then the session log, newest first. The log records sign-ins, refreshes, refresh failures, refused requests, deleted sessions, sign-outs, and launches without a saved session. While signed in and Status or Specs has a warning condition, it also records the vehicle state at each change in the warning the screen shows, visibility, connectivity, or the reads' pending or completed state, and once when the condition clears. Each of these entries names the warning by its banner title and gives the route, the reads' state and HTTP status, and the age of the cached status; tab switches and reads while nothing warns add none. These entries retain raw warning conditions, including brief conditions suppressed by the banner’s quiescence period, and distinguish Live data from a developer override; they contain no vehicle identifier, location, or response body. It keeps the newest 200 session events on the device through sign-outs, and apart from them the newest 100 diagnostics (these entries, Performance's data loads and background refreshes), so diagnostics never push out a session event. It holds no token, and shows a refresh token only as the first six hex digits of its SHA-256. Copy Log includes each event's time and epoch milliseconds so subsecond changes remain distinguishable.
- In Exact, Developer Tools appear in any build once developer mode is on, and Try Demo appears on the sign-in screen with them. Open `lexy://developer` to turn the mode on, and the Developer Mode switch to turn it off. `lexy://settings?developer=1` and `lexy://settings?developer=on` work too, and a trailing slash changes nothing. The device keeps the setting, and an alert says when it could not. The link opens Settings at its root with no transition, from a launch or from another tab; from a Settings screen it goes back as Back does. While signed out the link only turns the mode on, and the sign-in stays where it is.

| Concern | iOS | Android |
| --- | --- | --- |
| Maps section | The full row: probe, remembered choice, anchored SwiftUI chooser | Absent. Android's maps hand-off is a `geo:` intent resolved by the system (see the map screen's Platform notes), so there is no in-app preference to set |
| Build number source | Read from the binary's own Info.plist rather than the update manifest, so an update cannot make the row describe a build the phone doesn't have | `Constants.platform.android.versionCode` — the installed package's own build config, giving the same guarantee |
| Row icons | SF Symbols with a per-row tint | The same semantic registry names drawn as Material glyphs with the same tints |
| Row pressed state | SwiftUI's own highlight | Compose's own ripple (`clickable` indication), not JS opacity |
| Version copy | The value is selectable; a long press offers Copy | Not yet — Compose text spans aren't selectable through expo/ui today, so the row is read-only until a selection container or clipboard affordance exists |

- Exact’s Performance screen shows "Loading performance data…" while its metrics query is pending. A completed failed query shows the message; an empty successful query shows "Nothing recorded yet." Its metric lists are UIKit’s inset grouped lists, whose cells draw each section’s card and resize with the window as a fold animates it; Exact builds every row. The phone keeps all sections in one scroller; an unfolded view keeps the launch metrics in the leading scroller, with medians followed by screen metrics in the trailing scroller. The launch TTI row retains its Copy menu.

- In Exact, Clear hides the samples recorded so far, and the device keeps that choice. Copy Log on Session records each load of Performance’s data with its result, the rows it read, and its time in total, in reading and in processing; a time it could not measure reads "unavailable". These times leave out laying out and drawing the screen.

- In Exact, Performance and Updates each use one vertical scroll view under the native navigation heading. Both columns scroll together.
