// Drives and inspects the running "LoomClone Dev" app so an agent can see the
// menu bar popover. Built and run by `make ui` / `make screenshot`:
//
//   ui open | close         show or hide the popover (via the app's debug bridge)
//   ui state                print app and popover state as JSON (the bridge's /state)
//   ui get <path>           call any debug bridge route, e.g. "/mode?value=cameraOnly"
//   ui tree                 print the app's accessibility tree with screen frames
//   ui click <label>        real mouse click on the first element whose title,
//                           description, value or identifier is <label>
//   ui press <label>        accessibility press on that element instead
//   ui drag <label> <0-1>   drag a slider's knob to a fraction of its track
//   ui screenshot [title]   capture the open popover (or the window with this
//                           title, e.g. "Settings") and print the file path
//
// open/close/state/get talk to `DebugBridge` (Debug builds only). The rest use
// accessibility and real mouse events, which go through AppKit's own event
// handling the way a person's clicks do. The menu bar item itself can't be
// pressed this way on macOS 27 (MenuBarAgent draws it, and refuses AXPress).
//
// Needs Accessibility permission for the app running it (the terminal) and,
// for screenshots, Screen Recording permission.

import AppKit
import ApplicationServices

let bundleID = "is.danny.loomclone.dev"
let appName = "LoomClone Dev"
let screenshotFolder = "../docs/tasks-todo/temporary/screenshots"
let bridgeURL = "http://127.0.0.1:47323"

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

// MARK: - Accessibility

func attribute<T>(_ element: AXUIElement, _ name: String) -> T? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value as? T
}

func children(_ element: AXUIElement) -> [AXUIElement] {
    attribute(element, kAXChildrenAttribute) ?? []
}

/// Screen frame in global top-left coordinates (the same space CGEvent uses).
func frame(_ element: AXUIElement) -> CGRect? {
    guard let position: AXValue = attribute(element, kAXPositionAttribute),
          let size: AXValue = attribute(element, kAXSizeAttribute) else { return nil }
    var origin = CGPoint.zero
    var extent = CGSize.zero
    AXValueGetValue(position, .cgPoint, &origin)
    AXValueGetValue(size, .cgSize, &extent)
    return CGRect(origin: origin, size: extent)
}

func labels(_ element: AXUIElement) -> [String] {
    [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXIdentifierAttribute]
        .compactMap { attribute(element, $0) as String? }
        .filter { !$0.isEmpty }
}

func describe(_ element: AXUIElement) -> String {
    let role: String = attribute(element, kAXRoleAttribute) ?? "?"
    var parts = [role]
    parts += labels(element).map { "\"\($0)\"" }
    if let number: NSNumber = attribute(element, kAXValueAttribute) { parts.append("value=\(number)") }
    if let rect = frame(element) {
        parts.append("@ \(Int(rect.minX)),\(Int(rect.minY)) \(Int(rect.width))×\(Int(rect.height))")
    }
    if let enabled: Bool = attribute(element, kAXEnabledAttribute), !enabled { parts.append("disabled") }
    return parts.joined(separator: " ")
}

func appElement() -> AXUIElement {
    guard AXIsProcessTrusted() else {
        fail("No Accessibility permission. Grant it to the terminal app in System Settings → Privacy & Security → Accessibility.")
    }
    guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundleID).first else {
        fail("\(appName) isn't running. Start it with `make run`.")
    }
    return AXUIElementCreateApplication(app.processIdentifier)
}

/// The app's windows. The popover isn't listed in AXWindows, only among the
/// app's children (alongside its menu bar, which is skipped).
func roots(_ app: AXUIElement) -> [AXUIElement] {
    children(app).filter { attribute($0, kAXRoleAttribute) as String? != kAXMenuBarRole }
}

func find(_ label: String, in elements: [AXUIElement]) -> AXUIElement? {
    for element in elements {
        if labels(element).contains(label) { return element }
        if let match = find(label, in: children(element)) { return match }
    }
    return nil
}

func element(labelled label: String) -> AXUIElement {
    guard let match = find(label, in: roots(appElement())) else {
        fail("No element labelled \"\(label)\". Run `make ui CMD=tree` to see what's there.")
    }
    return match
}

func printTree(_ element: AXUIElement, depth: Int = 0) {
    print(String(repeating: "  ", count: depth) + describe(element))
    for child in children(element) {
        printTree(child, depth: depth + 1)
    }
}

// MARK: - Mouse

func post(_ type: CGEventType, at point: CGPoint) {
    CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left)?
        .post(tap: .cghidEventTap)
    usleep(30000)
}

func click(at point: CGPoint) {
    post(.mouseMoved, at: point)
    post(.leftMouseDown, at: point)
    post(.leftMouseUp, at: point)
}

func drag(from start: CGPoint, to end: CGPoint) {
    post(.mouseMoved, at: start)
    post(.leftMouseDown, at: start)
    let steps = 20
    for step in 1 ... steps {
        let t = CGFloat(step) / CGFloat(steps)
        post(.leftMouseDragged, at: CGPoint(x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t))
    }
    post(.leftMouseUp, at: end)
}

// MARK: - Debug bridge

func bridge(_ path: String) -> Data {
    guard let url = URL(string: bridgeURL + path), let data = try? Data(contentsOf: url) else {
        fail("Debug bridge not reachable at \(bridgeURL). Is \(appName) running? Start it with `make run`.")
    }
    return data
}

func popoverIsShown() -> Bool {
    let state = try? JSONSerialization.jsonObject(with: bridge("/state")) as? [String: Any]
    return (state?["popover"] as? [String: Any])?["shown"] as? Bool ?? false
}

// MARK: - Screenshot

/// Captures by window ID, which works even when the window is on another
/// space (e.g. while Danny's terminal is full screen). With no title it
/// captures the popover: on macOS 27 that's a status-level window, and its
/// window outlives a close, so the bridge confirms it's actually open.
func screenshot(title: String?) {
    if title == nil, !popoverIsShown() {
        fail("The popover isn't open. Open it with `make ui CMD=open`.")
    }
    let windows = CGWindowListCopyWindowInfo(.optionAll, kCGNullWindowID) as? [[String: Any]] ?? []
    func area(_ window: [String: Any]) -> Double {
        let bounds = window[kCGWindowBounds as String] as? [String: Double] ?? [:]
        return (bounds["Width"] ?? 0) * (bounds["Height"] ?? 0)
    }
    let statusLevel = Int(CGWindowLevelForKey(.statusWindow))
    let match = windows
        .filter { $0[kCGWindowOwnerName as String] as? String == appName }
        .filter {
            if let title { return $0[kCGWindowName as String] as? String == title }
            return $0[kCGWindowLayer as String] as? Int == statusLevel
        }
        .max { area($0) < area($1) }
    guard let id = match?[kCGWindowNumber as String] as? Int else {
        fail("\(appName) has no such window.")
    }
    try? FileManager.default.createDirectory(atPath: screenshotFolder, withIntermediateDirectories: true)
    let stamp = Date().formatted(.iso8601.year().month().day().time(includingFractionalSeconds: false))
        .replacingOccurrences(of: ":", with: "")
    let path = "\(screenshotFolder)/\(title ?? "popover")-\(stamp).png"
    let capture = Process()
    capture.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    capture.arguments = ["-x", "-o", "-l", String(id), path]
    try? capture.run()
    capture.waitUntilExit()
    guard capture.terminationStatus == 0 else { fail("screencapture failed (Screen Recording permission?)") }
    print(URL(fileURLWithPath: path).standardizedFileURL.path)
}

// MARK: - Main

let args = Array(CommandLine.arguments.dropFirst())
switch args.first {
case "open":
    print(String(bytes: bridge("/popover/open"), encoding: .utf8) ?? "")
case "close":
    print(String(bytes: bridge("/popover/close"), encoding: .utf8) ?? "")
case "state":
    print(String(bytes: bridge("/state"), encoding: .utf8) ?? "")
case "get" where args.count == 2:
    print(String(bytes: bridge(args[1]), encoding: .utf8) ?? "")
case "tree":
    roots(appElement()).forEach { printTree($0) }
case "click" where args.count == 2:
    guard let rect = frame(element(labelled: args[1])) else { fail("That element has no frame.") }
    click(at: CGPoint(x: rect.midX, y: rect.midY))
case "press" where args.count == 2:
    AXUIElementPerformAction(element(labelled: args[1]), kAXPressAction as CFString)
case "drag" where args.count == 3:
    let slider = element(labelled: args[1])
    guard let rect = frame(slider), let fraction = Double(args[2]),
          let value: NSNumber = attribute(slider, kAXValueAttribute),
          let low: NSNumber = attribute(slider, kAXMinValueAttribute),
          let high: NSNumber = attribute(slider, kAXMaxValueAttribute) else { fail("Not a slider, or bad fraction.") }
    let current = (value.doubleValue - low.doubleValue) / (high.doubleValue - low.doubleValue)
    let y = rect.midY
    drag(from: CGPoint(x: rect.minX + rect.width * current, y: y), to: CGPoint(x: rect.minX + rect.width * fraction, y: y))
case "screenshot":
    screenshot(title: args.count > 1 ? args[1] : nil)
default:
    fail("usage: ui open | close | state | get <path> | tree | click <label> | press <label> | drag <label> <0-1> | screenshot [title]")
}
