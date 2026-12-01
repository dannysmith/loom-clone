import Foundation

enum RecordingMode: String, CaseIterable {
    case cameraOnly
    case screenOnly
    case screenAndCamera

    var displayName: String {
        switch self {
        case .cameraOnly: "Camera"
        case .screenOnly: "Screen"
        case .screenAndCamera: "Screen + Camera"
        }
    }

    /// Label for the popover's mode picker. Kept short because macOS 26+
    /// segmented controls size every segment to the widest label, and after a
    /// click the control can briefly snap to that ideal width: with
    /// "Screen + Camera" that's 387pt, wider than the popover.
    var shortName: String {
        switch self {
        case .screenAndCamera: "Both"
        default: displayName
        }
    }

    var systemImage: String {
        switch self {
        case .cameraOnly: "video.fill"
        case .screenOnly: "rectangle.inset.filled"
        case .screenAndCamera: "rectangle.inset.filled.and.person.filled"
        }
    }

    func next() -> RecordingMode {
        let all = RecordingMode.allCases
        // Safe: self is always a member of allCases
        let idx = all.firstIndex(of: self)!
        return all[(idx + 1) % all.count]
    }
}
