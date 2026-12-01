# Popover layout on macOS 26+/27

The menu bar popover went janky after the move to macOS 27 / Xcode 27 (no app code changed). Controls overflowed the right edge, the whole popover content jumped sideways when switching mode or dragging a camera slider, and segment widths changed between renders. Work happens on the `popover-layout-macos27` branch.

## What we know

- macOS 26+ segmented controls are much wider than before. Measured minimums on macOS 27.2: mode picker 267pt, quality 182pt, fps 127pt; quality + fps on one row needs 318pt. A `.frame(width:)` can't shrink the AppKit control below its minimum, so it overflows, and once any row is wider than the inner width the content re-centres in the popover (the "sideways scroll").
- A segmented control's ideal width is (widest label × segments). With "Screen + Camera" the mode picker's ideal was 387pt. After a real click it briefly snaps to that ideal until SwiftUI next lays it out, which is why it stayed wide while the camera preview started. Setting the mode through the debug bridge does not reproduce it, so it lives in AppKit's click handling.
- The popover is an `NSPopover` hosting an `NSHostingController` with no explicit `sizingOptions`; its size follows the hosting view's Auto Layout constraints. Not shown to contribute so far.

## Done

- Camera-preview main-actor warnings from the 27 SDK (`ac1de4a`, on main).
- Popover 320pt wide, quality and fps stacked, `.buttonSizing(.flexible)` instead of fixed widths (`a38da23`).
- Camera sliders moved into a leaf view, so a drag no longer re-renders the whole popover (`a38da23`). Confirmed fixed by Danny.
- "Screen + Camera" → "Both" in the mode picker, bringing its ideal width to 213pt (`2bce4f9`).
- Agent tooling: the separate "LoomClone Dev" app, `make run` / `make ui` / `make screenshot`, and the Debug-only HTTP bridge. Documented in `AGENTS.md` under "Seeing and driving the app".

## To do

- [x] Danny: confirm mode switching by real clicks no longer widens the picker. Confirmed: mode switching, sliders and layout all behave.
- [x] Danny: add `sandbox.excludedCommands` for `make *`, `xcodebuild *` and `xcodegen *` to his local Claude settings.
- [ ] If anything jumps again: try `NSHostingController.sizingOptions = .preferredContentSize` (Apple's recommended setup for popovers) and drop the hard-coded `popover.contentSize`.
- [ ] SwiftFormat 0.64.7 added `nestedIf` / `repeatedGuard`; 7 files fail `swiftformat --lint`. Separate commit.
