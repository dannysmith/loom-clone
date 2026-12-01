import AppKit
import SwiftUI

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private var statusItem: NSStatusItem!
    private var popover: NSPopover!
    private var eventMonitor: Any?
    private var recordingPanel: RecordingPanel?
    private let shortcutManager = KeyboardShortcutManager()
    let coordinator = RecordingCoordinator()
    private let healAgent = HealAgent()
    let transcribeAgent = TranscribeAgent()
    #if DEBUG
        private var debugBridge: DebugBridge?
    #endif

    func applicationDidFinishLaunching(_: Notification) {
        setupStatusItem()
        setupPopover()
        #if DEBUG
            debugBridge = try? DebugBridge { [weak self] request in
                self?.handleDebugRequest(request) ?? DebugBridge.Response(status: 503, body: Data())
            }
        #endif

        // Hand agents to the coordinator so post-stop handoffs work,
        // and kick off startup scans for healing and transcription.
        coordinator.healAgent = healAgent
        coordinator.transcribeAgent = transcribeAgent
        Task { await healAgent.runStartupScan() }
        Task { await transcribeAgent.runStartupScan() }

        shortcutManager.register(
            coordinator: coordinator,
            onToggleRecord: { [weak self] in self?.handleRecord() },
            onStop: { [weak self] in self?.handleStop() },
            onPauseOrResume: { [weak coordinator] in
                guard let coordinator else { return }
                if coordinator.state == .recording {
                    coordinator.pauseRecording()
                } else if coordinator.state == .paused {
                    coordinator.resumeRecording()
                }
            },
            onCycleMode: { [weak coordinator] in coordinator?.cycleMode() }
        )

        // When the compositor's terminal-error path stops a recording on its
        // own, the coordinator needs to tell us to hide the floating panel —
        // it doesn't own it.
        coordinator.onTerminalRecordingStop = { [weak self] in
            self?.recordingPanel?.hide()
        }

        // Device enumeration + camera preview lifecycle are owned by
        // `popoverDidOpen()` / `popoverWillClose()`, so the camera hardware
        // (and the macOS green indicator) is only active when the popover is
        // visible or a recording is in progress.
    }

    func applicationWillTerminate(_: Notification) {
        shortcutManager.unregister()
        if let monitor = eventMonitor {
            NSEvent.removeMonitor(monitor)
        }
    }

    // MARK: - Status Item

    private func setupStatusItem() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)

        if let button = statusItem.button {
            // A hammer marks the Debug app ("LoomClone Dev") so it's
            // distinguishable from the installed copy in the menu bar.
            button.image = NSImage(
                systemSymbolName: AppEnvironment.isDebug ? "hammer.circle" : "record.circle",
                accessibilityDescription: "LoomClone"
            )
            button.action = #selector(togglePopover)
            button.target = self
            button.sendAction(on: [.leftMouseUp, .rightMouseUp])
        }
    }

    private func setupPopover() {
        let popover = NSPopover()
        popover.contentSize = NSSize(width: 320, height: 420)
        popover.behavior = .transient
        popover.animates = true
        popover.delegate = self

        let content = MenuView(coordinator: coordinator, onRecord: { [weak self] in
            self?.handleRecord()
        })
        popover.contentViewController = NSHostingController(rootView: content)
        self.popover = popover

        // Close popover when clicking outside. Skipped while the debug bridge
        // has pinned it open (`.applicationDefined`); Release builds never pin.
        eventMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
            guard let self, popover.behavior == .transient else { return }
            closePopover()
        }
    }

    @objc private func togglePopover(_: NSStatusBarButton) {
        let event = NSApp.currentEvent
        if event?.type == .rightMouseUp {
            // Right click: show quit menu
            showQuitMenu()
            return
        }

        if popover.isShown {
            closePopover()
        } else {
            openPopover()
        }
    }

    private func openPopover() {
        guard let button = statusItem.button else { return }
        popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
        popover.contentViewController?.view.window?.makeKey()
    }

    private func closePopover() {
        popover.performClose(nil)
    }

    private func showQuitMenu() {
        let menu = NSMenu()
        menu.addItem(
            NSMenuItem(
                title: "Quit LoomClone",
                action: #selector(NSApplication.terminate(_:)),
                keyEquivalent: "q"
            )
        )
        statusItem.menu = menu
        statusItem.button?.performClick(nil)
        statusItem.menu = nil
    }

    // MARK: - Recording

    private func handleRecord() {
        guard coordinator.canStartRecording else { return }
        closePopover()
        coordinator.startRecording()
        showRecordingPanel()
    }

    private func showRecordingPanel() {
        if recordingPanel == nil {
            recordingPanel = RecordingPanel(
                coordinator: coordinator,
                onStop: { [weak self] in self?.handleStop() },
                onCancel: { [weak self] in self?.handleCancel() }
            )
        }
        recordingPanel?.show()
    }

    // MARK: - Popover Delegate

    // See the `NSPopoverDelegate` extension below for the lifecycle hooks
    // that start and stop the camera preview.

    func handleCancel() {
        if coordinator.cancelRecording() {
            recordingPanel?.hide()
        }
    }

    func handleStop() {
        // If we're cancelling a countdown, just stop and hide — no URL to copy.
        let wasCountingDown = coordinator.state == .countingDown

        coordinator.stopRecording()
        recordingPanel?.hide()

        guard !wasCountingDown else { return }

        // Copy URL to clipboard when available
        Task {
            try? await Task.sleep(for: .seconds(1))
            if let url = coordinator.lastVideo?.url {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(url, forType: .string)
                // Share URLs are sensitive for private/unlisted videos —
                // log the event, not the URL (same rule as the stop flow).
                Log.app.log("Share URL copied to clipboard")
            }
        }
    }
}

// MARK: - NSPopoverDelegate

extension AppDelegate: NSPopoverDelegate {
    func popoverWillShow(_: Notification) {
        coordinator.popoverDidOpen()
    }

    func popoverDidClose(_: Notification) {
        coordinator.popoverWillClose()
    }
}

// MARK: - Debug Bridge

#if DEBUG
    private extension AppDelegate {
        /// Routes for `DebugBridge`. Every route responds with `/state`'s JSON
        /// (after acting, where it acts):
        ///   /state                   app and popover state
        ///   /popover/open, /close    show (pinned open) or hide the popover
        ///   /mode?value=cameraOnly   set the recording mode (a `RecordingMode` raw value)
        func handleDebugRequest(_ request: DebugBridge.Request) -> DebugBridge.Response {
            switch request.path {
            case "/state":
                break
            case "/popover/open":
                // Pinned, so it stays open while Danny uses other apps or
                // spaces. Off-space windows can still be captured by ID.
                popover.behavior = .applicationDefined
                openPopover()
            case "/popover/close":
                closePopover()
                popover.behavior = .transient
            case "/mode":
                guard let mode = request.query["value"].flatMap(RecordingMode.init(rawValue:)) else {
                    return debugJSON(["error": "value must be one of \(RecordingMode.allCases.map(\.rawValue))"], status: 400)
                }
                coordinator.mode = mode
            default:
                return debugJSON(["error": "unknown path \(request.path)"], status: 404)
            }
            return debugJSON(debugState())
        }

        func debugState() -> [String: Any] {
            let hostingView = popover.contentViewController?.view
            return [
                "state": "\(coordinator.state)",
                "mode": coordinator.mode.rawValue,
                "availableModes": coordinator.availableModes.map(\.rawValue),
                "outputPreset": coordinator.outputPreset.label,
                "frameRate": coordinator.frameRate.rawValue,
                "display": coordinator.selectedDisplay.map { "\($0.displayID)" } ?? NSNull(),
                "camera": coordinator.selectedCamera?.localizedName ?? NSNull(),
                "microphone": coordinator.selectedMicrophone?.localizedName ?? NSNull(),
                "popover": [
                    "shown": popover.isShown,
                    "contentSize": "\(popover.contentSize)",
                    // AppKit screen coordinates: origin at the bottom left.
                    "windowFrame": hostingView?.window.map { "\($0.frame)" } ?? NSNull(),
                    "hostingViewFrame": hostingView.map { "\($0.frame)" } ?? NSNull(),
                    "fittingSize": hostingView.map { "\($0.fittingSize)" } ?? NSNull(),
                ] as [String: Any],
            ]
        }

        func debugJSON(_ object: [String: Any], status: Int = 200) -> DebugBridge.Response {
            let body = (try? JSONSerialization.data(withJSONObject: object, options: [.prettyPrinted, .sortedKeys])) ?? Data()
            return DebugBridge.Response(status: status, body: body)
        }
    }
#endif
