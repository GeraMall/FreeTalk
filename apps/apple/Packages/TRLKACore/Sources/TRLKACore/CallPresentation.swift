import Foundation

/// Resolve the visible stage from live media, rather than remembering that a camera was once on.
public enum CallPresentation: Equatable, Sendable {
    case voicePortrait
    case voiceList
    case tiles
    case directVideo(primary: String, secondary: String?)

    public init(direct: Bool, compact: Bool, participants: [String], selfID: String,
                waitingCount: Int, cameras: Set<String>, screens: Set<String>, preferredCamera: String?) {
        let members = Set(participants)
        let cameras = cameras.intersection(members)
        let screens = screens.intersection(members)
        let pair = direct && participants.count <= 2 && participants.count + max(0, waitingCount) <= 2
        if pair && screens.isEmpty {
            guard !cameras.isEmpty else { self = .voicePortrait; return }
            let remote = participants.first { $0 != selfID }
            let primary: String
            if let preferredCamera, cameras.contains(preferredCamera) { primary = preferredCamera }
            else { primary = remote ?? participants.first ?? selfID }
            // Keep the partner's avatar as a return target when only our own camera is expanded.
            let secondary = primary == selfID ? remote : participants.first { $0 != primary && cameras.contains($0) }
            self = .directVideo(primary: primary, secondary: secondary)
        } else if !cameras.isEmpty || !screens.isEmpty || !compact {
            self = .tiles
        } else {
            self = .voiceList
        }
    }
}

/// Normalized placement preserves the selected corner when the phone rotates.
public struct CallPreviewPlacement: Equatable, Sendable {
    public var horizontal: Double
    public var vertical: Double

    public init(horizontal: Double = 1, vertical: Double = 1) {
        self.horizontal = Self.unit(horizontal)
        self.vertical = Self.unit(vertical)
    }

    public func moving(x: Double, y: Double, availableWidth: Double, availableHeight: Double) -> Self {
        Self(horizontal: horizontal + (availableWidth > 0 ? x / availableWidth : 0),
             vertical: vertical + (availableHeight > 0 ? y / availableHeight : 0))
    }

    private static func unit(_ value: Double) -> Double { value.isFinite ? min(1, max(0, value)) : 1 }
}
