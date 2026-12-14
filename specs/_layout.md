# Root layout

- **Route:** `/` (root stack) — iOS ✅ · Android —

## Purpose

The app's outermost shell. It installs the providers every screen depends on,
configures performance instrumentation, and hosts the auth boundary: a stack
that shows the signed-in tab section or the sign-in screen, never both.

## Data

- `useAuth().session` from the auth provider — the only value the boundary
  reads in the React Native app. The session is loaded **synchronously** from
  secure storage during the first render, and the persisted query cache is
  hydrated at module scope before React renders, so the first tree already
  knows who is signed in and contains the cached vehicle. The Exact build
  resolves its session at runtime; its baked first frame shows a neutral
  vehicle shell until that answer arrives.

## Structure

Providers, outermost first:

1. Gesture root — paints the app's grouped background, so the window matches the
   splash screen's background color and no white frame shows through between the
   splash and the first content paint.
2. Auth provider — session, sign-in flow, `runAuthorized`.
3. Vehicle data provider — the query client (hydrated from the persisted cache).
4. Theme provider — follows the system light/dark setting.
5. Two headless recorders that run for the app's lifetime: an update-history
   recorder and an emergency-launch reporter.
6. Debug-override provider — supplies the Data State override used by dev and
   preview builds; a no-op in production.
7. The root navigator.

The root navigator is a stack of these screens, all with their own headers
hidden (each section draws its own chrome):

- `index` — the entry redirect.
- `(tabs)` — rendered only while a session exists.
- `sign-in` — rendered only while there is no session.

The two are mutually exclusive guards on the same stack, so signing in or out
swaps which screen exists rather than pushing a route.

Stack-wide screen options: transparent header with no shadow, minimal back
button, blue tint on header controls, and the grouped background behind content.

## States

Signed in and signed out are the resolved states. Neither build shows sign-in
before it knows the session is absent. A stored session whose token turns out
to be dead is discovered behind the screen: the session manager refreshes in the background, and if the refresh
token is rejected it clears the session and the cached vehicle data, which drops
the user back to sign-in with an explanatory message already set.
The Exact build keeps its Keychain session with Exact's `@exact/oauth` across
updates. The exception is the update from a build with Lexy's own OAuth client:
its first launch forgets that build's session, its vehicle data and demo mode,
and asks for one sign-in. Lexus refusing the refresh token (`invalid_grant`) ends the session, as do
OpenID Connect's sign-in-again errors and a refreshed ID token that fails its
checks; rate limits, network failures, a refresh with no reply and other server
errors keep the session for retry. A read the gateway refuses (403, or 401)
renews the token once and tries again, one renewal at a time, and each rotated
refresh token is kept before its access token is used. By `@exact/oauth`'s
rule, a token the gateway refuses right after the renewal that issued it is not
renewed again until the gateway's `Date` says it has expired or, its expiry
unknown, that a minute has passed since that refusal: those reads fail with the
refusal, and a refusal without a `Date` renews as any other does. Initial
sign-in requires an ID token. Signing out also asks Lexus to revoke the refresh token, and forgets the
session whether or not Lexus answers.

Exact waits for active writes before clearing vehicle data. Late replies cannot
restore it after sign-out. Exact3 uses a vehicle only after the current session
restores it or receives it from discovery. While discovery is pending, a new
sign-in shows the loading cards. Readings must belong to the current VIN, even
when two sessions use the same vehicle. Personal choices, including the maps
app, remain saved.

## Interactions

None of its own.

## Platform notes

- Exact3 restores the signed-in account’s vehicle list from SQLite and reads the selected VIN’s saved readings before requesting fresh data. A launch without a saved vehicle shows the loading cards. Changing the system appearance updates the visible route without resetting navigation.

- On iOS, UIKit sets the navigation and tab bar insets. In Exact3 the keyboard
  reduces the visible area of the form (`interactive-widget="resizes-visual"`).
  The form scrolls to reveal the focused section while the bars keep their frames.

- The Exact app uses automatic safe-area fitting. Exact3 draws the background
  edge to edge and uses the controller’s layout margins for page content.
  Both keep the Duo’s side controls clear.

- **No transition animation on the root stack.** The root stack only ever
  switches between auth-boundary screens (`index` → tabs, sign-in ↔ tabs). Those
  should appear in place rather than slide in, so a logged-in launch looks like
  the car screen "just being there". Drill-down animation belongs to the nested
  tab stacks, which keep their defaults. Any platform implementing this layout
  should suppress the root-level transition the same way.
- Observe (performance instrumentation) is configured once at module load with
  the router integration enabled. Debug builds do not dispatch unless
  `EXPO_PUBLIC_OBSERVE_DEV=1` is set when starting the bundler; release builds
  ignore that flag.

| Concern | iOS | Android |
| --- | --- | --- |
| Root background paint | Gesture root painted with the grouped background to match the splash | — |
