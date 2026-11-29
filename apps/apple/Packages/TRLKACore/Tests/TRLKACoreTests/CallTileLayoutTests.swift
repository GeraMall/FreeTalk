import XCTest
@testable import TRLKACore

final class CallTileLayoutTests: XCTestCase {
    func testPhoneAndTabletUseSameTileDimensionsWithoutOverlap() {
        for width in [288.0, 358, 800, 960] {
            for count in 1...8 {
                let layout = CallTileLayout(width: width, height: 560, count: count)
                XCTAssertEqual(layout.frames.count, count)
                let first = layout.frames[0]
                for (index, frame) in layout.frames.enumerated() {
                    XCTAssertEqual(frame.width, first.width, accuracy: 0.01)
                    XCTAssertEqual(frame.height, first.height, accuracy: 0.01)
                    XCTAssertGreaterThanOrEqual(frame.x, 0)
                    XCTAssertGreaterThanOrEqual(frame.y, 0)
                    XCTAssertLessThanOrEqual(frame.x + frame.width, width + 1)
                    XCTAssertLessThanOrEqual(frame.y + frame.height, layout.canvasHeight + 1)
                    for other in layout.frames.dropFirst(index + 1) {
                        let overlaps = frame.x < other.x + other.width - 1 && other.x < frame.x + frame.width - 1 && frame.y < other.y + other.height - 1 && other.y < frame.y + frame.height - 1
                        XCTAssertFalse(overlaps)
                    }
                }
            }
        }
    }

    func testOddPortraitRowCentersItsLastTileWithoutStretchingIt() {
        let layout = CallTileLayout(width: 358, height: 550, count: 3)
        let first = layout.frames[0], last = layout.frames[2]
        XCTAssertGreaterThan(last.y, first.y)
        XCTAssertEqual(last.width, first.width, accuracy: 0.01)
        XCTAssertEqual(last.height, first.height, accuracy: 0.01)
        XCTAssertEqual(last.x + last.width / 2, 179, accuracy: 0.01)
    }
    func testShortLandscapeKeepsUsableTilesAndScrollsInsteadOfCoveringControls() {
        let layout = CallTileLayout(width: 700, height: 130, count: 8)
        XCTAssertTrue(layout.needsScroll)
        XCTAssertTrue(layout.frames.allSatisfy { min($0.width, $0.height) >= 90 })
    }
    func testTwoPeopleShareTheAreaFiftyFifty() {
        let layout = CallTileLayout(width: 358, height: 550, count: 2)
        XCTAssertEqual(layout.frames[0].width, 358)
        XCTAssertEqual(layout.frames[0].height, 270)
        XCTAssertEqual(layout.frames[1].height, 270)
    }

    func testWideCallCanShowFourEqualTilesInTwoColumns() {
        let layout = CallTileLayout(width: 900, height: 610, count: 4)
        XCTAssertFalse(layout.needsScroll)
        XCTAssertEqual(layout.frames.count, 4)
        for (frame, position) in zip(layout.frames, [(0.0, 0.0), (455, 0), (0, 310), (455, 310)]) {
            XCTAssertEqual(frame.x, position.0, accuracy: 0.01)
            XCTAssertEqual(frame.y, position.1, accuracy: 0.01)
        }
    }

    func testEmptyRoomHasNoPhantomTile() {
        let layout = CallTileLayout(width: 390, height: 600, count: 0)
        XCTAssertTrue(layout.frames.isEmpty)
        XCTAssertFalse(layout.needsScroll)
    }

    func testVoiceTilesShrinkAfterLastCameraStopsOnTablet() {
        for count in 1...8 {
            let video = CallTileLayout(width: 900, height: 610, count: count)
            let voice = CallTileLayout(width: 900, height: 610, count: count, hasVideo: false)
            XCTAssertLessThan(voice.canvasHeight, video.canvasHeight)
            XCTAssertTrue(voice.frames.allSatisfy { $0.height <= 148 })
            XCTAssertEqual(voice.frames.count, count)
        }
    }
}
