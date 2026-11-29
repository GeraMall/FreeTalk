import XCTest
@testable import TRLKACore

final class CallPresentationTests: XCTestCase {
    private func stage(_ cameras: Set<String> = [], preferred: String? = nil, members: [String] = ["self", "peer"],
                       waiting: Int = 0, direct: Bool = true, compact: Bool = true, screens: Set<String> = []) -> CallPresentation {
        CallPresentation(direct: direct, compact: compact, participants: members, selfID: "self", waitingCount: waiting,
                         cameras: cameras, screens: screens, preferredCamera: preferred)
    }

    func testVoiceCameraSwapAndBothCamerasOffReturnToPortrait() {
        XCTAssertEqual(stage(), .voicePortrait)
        XCTAssertEqual(stage(["self", "peer"]), .directVideo(primary: "peer", secondary: "self"))
        XCTAssertEqual(stage(["self", "peer"], preferred: "self"), .directVideo(primary: "self", secondary: "peer"))
        XCTAssertEqual(stage(["peer"], preferred: "self"), .directVideo(primary: "peer", secondary: nil))
        XCTAssertEqual(stage([], preferred: "self"), .voicePortrait)
    }

    func testOwnCameraStaysInPreviewUntilPeerSendsVideo() {
        XCTAssertEqual(stage(["self"]), .directVideo(primary: "peer", secondary: "self"))
        XCTAssertEqual(stage(["self"], preferred: "self"), .directVideo(primary: "self", secondary: "peer"))
        XCTAssertEqual(stage(["self"], preferred: "peer"), .directVideo(primary: "peer", secondary: "self"))
        XCTAssertEqual(stage(["self"], members: ["self"]), .directVideo(primary: "self", secondary: nil))
    }

    func testThirdPersonAndWaitingInviteUseListThenRestorePortraitOnLeave() {
        XCTAssertEqual(stage(members: ["self", "peer", "guest"]), .voiceList)
        XCTAssertEqual(stage(waiting: 1), .voiceList)
        XCTAssertEqual(stage(members: ["self", "peer"]), .voicePortrait)
        XCTAssertEqual(stage(["guest"], members: ["self", "peer", "guest"]), .tiles)
        XCTAssertEqual(stage(["guest"], preferred: "guest"), .voicePortrait)
    }

    func testGroupsAndScreensKeepGridPolicy() {
        XCTAssertEqual(stage(direct: false), .voiceList)
        XCTAssertEqual(stage(direct: false, compact: false), .tiles)
        XCTAssertEqual(stage(screens: ["peer"]), .tiles)
        XCTAssertEqual(stage(["self"], screens: ["peer"]), .tiles)
    }

    func testPreviewPlacementStaysInsideBoundsAfterDraggingAndRotation() {
        let start = CallPreviewPlacement()
        XCTAssertEqual(start, CallPreviewPlacement(horizontal: 1, vertical: 1))
        let dragged = start.moving(x: -100, y: -200, availableWidth: 200, availableHeight: 400)
        XCTAssertEqual(dragged, CallPreviewPlacement(horizontal: 0.5, vertical: 0.5))
        XCTAssertEqual(dragged.moving(x: 10000, y: -10000, availableWidth: 500, availableHeight: 100), CallPreviewPlacement(horizontal: 1, vertical: 0))
        XCTAssertEqual(dragged.moving(x: 100, y: 100, availableWidth: 0, availableHeight: 0), dragged)
        XCTAssertEqual(CallPreviewPlacement(horizontal: .nan, vertical: .infinity), start)
    }
}
