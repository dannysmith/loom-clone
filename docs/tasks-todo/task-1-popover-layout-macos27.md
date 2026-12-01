# Popover layout on macOS 26+/27

The menu bar popover went janky after the move to macOS 27 / Xcode 27 (no app code changed). Controls overflow the right edge, the whole popover content jumps sideways when switching mode or dragging a camera slider, and segment widths change between renders. Work happens on the `popover-layout-macos27` branch.

## What we know

- macOS 26+ segmented controls are much wider than before. Measured minimums on macOS 27.2: mode picker 267pt, quality 182pt, fps 127pt; quality + fps on one row needs 318pt. A `.frame(width:)` can't shrink the AppKit control below its minimum, so it overflows, and once any row is wider than the inner width the content re-centres in the popover (the "sideways scroll").
- `MenuView` reads `coordinator.cameraAdjustments` directly in its body, so every slider tick re-renders the whole popover and rebuilds all three `NativePopUpPicker` menus. This is the same mistake as the old mic-meter "picker flood": high-frequency reads belong in a leaf view.
- The popover is an `NSPopover` hosting an `NSHostingController` with no explicit `sizingOptions`, so its size follows the hosting view's Auto Layout constraints, which SwiftUI recomputes on every content change. Unverified whether this contributes.
- Fixed already: the camera-preview main-actor warnings from the 27 SDK (`ac1de4a`, on main).

## Done on the branch (uncommitted, needs checking)

- Popover 300 → 320pt. Quality and fps on separate rows. `.buttonSizing(.flexible)` on the three segmented pickers, the Record button and the last-video visibility picker, replacing fixed widths. First open looks right; mode switches and slider drags are still janky.

## To do

- [ ] Agent tooling so an agent can open the popover, drive it and screenshot it (see below), then reproduce the jank before fixing more.
- [ ] Move the camera adjustments section into a leaf view that reads `cameraAdjustments` itself.
- [ ] Audit `MenuView` for any other non-trivial reads in its body.
- [ ] Try `NSHostingController.sizingOptions = .preferredContentSize` (Apple's recommended setup for popovers) and drop the hard-coded `popover.contentSize`.
- [ ] Find what changes size on a mode switch (log the popover window and hosting view frames on each layout).
- [ ] SwiftFormat 0.64.7 added `nestedIf` / `repeatedGuard`; 7 files fail `swiftformat --lint`. Separate commit, after the popover works.

## Agent tooling idea

Borrowed from `~/dev/voicepad` (`scripts/mac-app.sh`, `make screenshot-mac`): find the window with `CGWindowListCopyWindowInfo`, capture it with `screencapture -l <id>`, run outside the sandbox via `make`. For the popover, the window to find is LoomClone's popover-level window. Driving it: either System Events accessibility (click the status item, press segments, set slider values), or a Debug-only hook in the app (a distributed notification that opens the popover / sets the mode) plus logging of layout frames, which catches transient jumps that screenshots miss.
