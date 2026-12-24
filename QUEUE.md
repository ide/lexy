# Queue

What would make sense to do next in Lexy. Add an item when you find something worth doing, and delete it when it lands.

- **Test the Exact app in its own process on a simulator.** No test covers what Exact's `SessionView` makes of the app: the keyboard, touches, popovers, the navigation bars and the swipe back. [`exact/README.md`](exact/README.md#check-on-a-simulator) says why XCTest in the app's process comes first. It needs a small app that hosts it, as Exact builds Lexy without an Xcode project.
