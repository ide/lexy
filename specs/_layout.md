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
to be dead is discovered behind the screen: the session manager refreshes in
the background, and if the refresh token is rejected it clears the session and
the cached vehicle data, which drops the user back to sign-in with an
explanatory message already set.

The Exact build keeps its Keychain session across updates, except one that an
early build kept in another form: the first launch of this build forgets it,
with its vehicle data and demo mode, and asks for one sign-in. The session ends
when Lexus refuses the refresh token (`invalid_grant`), answers with an OpenID
Connect error that asks for a new sign-in, or sends a renewed ID token that
fails its checks. A rate limit, a network failure, a renewal without a reply
and other server errors keep the session, and the next read tries again. When
the device cannot read the session, as between a restart and the first unlock,
Exact keeps the launch screen and tries again each second while it shows.

A read that the gateway refuses (403, or 401) renews the token once and is sent
again. Exact runs one call at a time, so two never renew at once, and it keeps
each rotated refresh token before anything else, also when a newer read takes
the place of the one that renewed. A token that the gateway refuses right after its renewal is not renewed again until the
gateway's `Date` says that it has expired or, its expiry unknown, that a minute
has passed since that refusal: those reads fail with the refusal, and a refusal
without a `Date` renews as any other does.

A sign-in must come with an ID token. Signing out forgets the session, then
asks Lexus to revoke the refresh token; the session is gone whether or not
Lexus answers. A reply that arrives after a sign-out cannot restore the vehicle
data that it cleared.

A screen on Exact uses a vehicle only once this session restores or discovers
it. While discovery is pending, a new sign-in shows the loading cards. Readings
belong to the current VIN, even when two sessions use the same car. Personal
choices, such as the maps app, stay saved.

## Interactions

None of its own.

## Platform notes

- Exact restores the signed-in account’s vehicle list from SQLite and reads the selected VIN’s saved readings before requesting fresh data. A launch without a saved vehicle shows the loading cards. Changing the system appearance updates the visible route without resetting navigation.

- On iOS, UIKit sets the navigation and tab bar insets. In Exact, the keyboard
  reduces the visible area of the form (`interactive-widget="resizes-visual"`).
  The form scrolls to reveal the focused section while the bars keep their frames.

- Exact draws each screen’s background edge to edge and keeps its content on the
  controller’s layout margins, which clear the Duo’s side controls.

- Launch and restoration appear in place. While the app is active, Exact
  crossfades between sign-in and the tabs, unless Reduce Motion is on. The Expo
  app switches in place. Navigation within a tab keeps the platform transition.
- Observe (performance instrumentation) is configured once at module load with
  the router integration enabled. Debug builds do not dispatch unless
  `EXPO_PUBLIC_OBSERVE_DEV=1` is set when starting the bundler; release builds
  ignore that flag.

| Concern | iOS | Android |
| --- | --- | --- |
| Root background paint | Gesture root painted with the grouped background to match the splash | — |
