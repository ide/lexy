# Tabs layout

- **Route:** `/(tabs)` — iOS ✅ · Android —

## Purpose

The signed-in section: a bottom tab bar over a stack for each tab. It is also where the
app's "keep the vehicle data fresh" policy is mounted.

## Data

The tab set is data, not markup — `src/navigation/tab-config.ts` owns it so both
platforms build the same bar from the same list:

| Route | Label | Icon (default / selected) |
| --- | --- | --- |
| `status` | Status | `car` / `car.fill` |
| `details` | Specs | `list.bullet.rectangle` / `list.bullet.rectangle.fill` |
| `settings` | Settings | `gearshape` / `gearshape.fill` |

`status` is the initial route. The bar is tinted with the app's system blue and
its minimize-on-scroll behavior is `never` (also from `tab-config.ts`).

Icon names are SF Symbols; an Android tree substitutes its own glyph set but
must keep the same tabs in the same order with the same labels.

## Structure

A native tab bar with one trigger per entry, each carrying an icon and a label.
Each tab hosts its own stack, so drill-downs push inside the selected tab and
the bar stays put.

## States

None of its own — each tab's stack owns its content.

## Interactions

Selecting a tab switches sections. Nothing else.

## Behavior: automatic refresh scope

`useVehicleAutoRefresh()` is mounted **here and nowhere else**, and this scope is
deliberate:

- The whole signed-in vehicle section stays mounted across tab switches and
  pushed routes, so the policy runs exactly once and covers every screen that
  shows vehicle data — including screens that read the vehicle query directly
  rather than through the shared screen hook (the location sheet is one).
- Hanging it off a screen would leave whichever screens forgot to call it
  uncovered, and would re-run the same policy once per mounted screen.
- It reads the queries directly rather than through the screens' hook, so a
  dev-only Data State override — which rewrites what the *screens* see — cannot
  make the app refresh against a previewed state instead of the real one.

The policy itself (`src/hooks/use-vehicle-auto-refresh.ts` +
`src/data/resume-refresh.ts`): whenever the app returns to the foreground, and
whenever the status query's write timestamp changes (which covers mount,
including the launch where the persisted cache restores a moment *after* the
first render), it evaluates the cached status snapshot's age and picks a rung:

- under 1 minute — do nothing;
- 1–15 minutes — plain refetch (cheap, doesn't touch the car);
- over 15 minutes — prime first (wake the telematics unit so every module
  reports), then refetch.

A fetch already in flight is the refresh this would have started, so it bows
out. At most one automatic refresh runs at a time; a second call joins the
running one. It is deliberately *not* keyed on "is fetching", so a failed
refresh does not retry-storm — the cost is that a failure isn't retried until
the next foreground, which the Status screen's "Couldn't refresh" banner already
explains.

`useIsAutoRefreshing()` exposes whether one is running; only *automatic*
refreshes are announced on screen, because a pull-to-refresh already shows its
own spinner and the re-reads that confirm a lock command are not a refresh of
stale data at all.

## Platform notes

- Exact uses the red Lexy accent for the active tab and actions. Each tab’s page scrolls only vertically, so a sideways swipe leaves it in place. Folding or unfolding the Duo keeps the content between the system margins and clear of the side controls. The map in Last Parked pans in both directions.

- Exact reads again on a launch and on each return to the app, but does not wake the car for it as the ladder above does. A return reads the status, tires and climate settings again when the status is a minute old, or when its last read failed and Lexus had not refused the session. It reads the vehicle list again when that failed in the same way. Only a pull, the first dashboard after a sign-in and the wait to confirm a lock ask the car to report. iOS also schedules a background refresh, which reads what Lexus has for the next launch to start from.

- Exact uses UIKit’s default header treatment on every screen except Status, which uses soft scroll edges.

- Exact scroll views span the window, and their content sits on UIKit’s layout margins, in line with the navigation bar’s title and items: 16 points on an iPhone 18 Pro, 20 on a folded Duo’s outer display, and the width of the side controls beside them. Beside a book fold, each column stands 16 points clear of the hinge and reserves only its outer edge. Scroll indicators stay outside the side controls. UIKit’s vertical clearance applies once, also in sheets and in Login Flow.

- Exact leaves navigation-title font, weight, color, and header spacing to UIKit. Map and login previews use inline titles; other routes use large titles. UIKit supplies the bottom safe area once; page padding adds only content spacing.

| Concern | iOS | Android |
| --- | --- | --- |
| Tab bar | Native tabs, non-transparent at scroll edge, never minimizes | — |
