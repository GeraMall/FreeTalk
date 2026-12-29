import XCTest
import WebRTC
import CoreVideo
@testable import TRLKAMedia

private final class FrameProbe: NSObject, RTCVideoRenderer {
    private let received: XCTestExpectation
    private let lock = NSLock()
    private var finished = false
    init(_ received: XCTestExpectation) { self.received = received }
    func setSize(_ size: CGSize) {}
    func renderFrame(_ frame: RTCVideoFrame?) {
        guard frame != nil else { return }
        lock.lock(); defer { lock.unlock() }
        if !finished { finished = true; received.fulfill() }
    }
}

final class MediaPeerTests: XCTestCase {
    func testICEIndexIsBoundedForRoomAndScreenChannels() {
        XCTAssertNil(MediaPeer.decodeCandidate(["candidate": "test", "sdpMLineIndex": Int.max]))
        XCTAssertNil(MediaPeer.decodeCandidate(["candidate": "test", "sdpMLineIndex": -1]))
        XCTAssertNil(MediaPeer.decodeCandidate(["candidate": String(repeating: "x", count: 8001)]))
        XCTAssertEqual(MediaPeer.decodeCandidate(["candidate": "test", "sdpMLineIndex": NSNull()])?.sdpMLineIndex, 0)
        XCTAssertEqual(MediaPeer.decodeCandidate(["candidate": "test", "sdpMLineIndex": 2])?.sdpMLineIndex, 2)
    }

    @MainActor
    func testNativePeersHandleGlareAndReceiveVideoAfterCameraRestart() async throws {
        RTCInitializeSSL()
        let factory = RTCPeerConnectionFactory(encoderFactory: RTCDefaultVideoEncoderFactory(), decoderFactory: RTCDefaultVideoDecoderFactory())
        let first = try MediaPeer(id: "bbbb", localID: "aaaa", factory: factory, audio: nil, ice: [], camera: nil)
        let second = try MediaPeer(id: "aaaa", localID: "bbbb", factory: factory, audio: nil, ice: [], camera: nil)
        defer { first.close(); second.close() }
        func deliver(_ message: [String: Any], to peer: MediaPeer) {
            if let description = message["description"] as? [String: Any], let type = message["type"] as? String, let sdp = description["sdp"] as? String {
                peer.description(type: type, sdp: sdp)
            } else if let value = message["candidate"] as? [String: Any], let sdp = value["candidate"] as? String {
                peer.candidate(RTCIceCandidate(sdp: sdp, sdpMLineIndex: Int32(value["sdpMLineIndex"] as? Int ?? 0), sdpMid: value["sdpMid"] as? String))
            }
        }
        first.sendSignal = { deliver($0, to: second) }
        second.sendSignal = { deliver($0, to: first) }
        first.failed = { XCTFail("First peer: \($0)") }
        second.failed = { XCTFail("Second peer: \($0)") }
        let connected = expectation(description: "Native peers connected with simultaneous offers")
        var fulfilled = false
        let check = {
            let states: [RTCIceConnectionState] = [.connected, .completed]
            if !fulfilled && states.contains(first.state) && states.contains(second.state) { fulfilled = true; connected.fulfill() }
        }
        first.changed = check; second.changed = check
        first.negotiate(); second.negotiate()
        await fulfillment(of: [connected], timeout: 25)

        // Both channels use the same real negotiation and encoders as the phone.
        // Consecutive restarts catch stale MID/track mappings after a sender is removed.
        for (index, kind) in ["camera", "camera", "camera", "screen", "screen", "screen"].enumerated() {
            let received = expectation(description: "Video frame received, \(kind) run \(index)")
            let probe = FrameProbe(received)
            let source = factory.videoSource()
            source.adaptOutputFormat(toWidth: 320, height: 240, fps: 20)
            let capture = RTCVideoCapturer(delegate: source)
            let track = factory.videoTrack(with: source, trackId: "\(kind)-\(index)")
            var attached = false
            var renderedTrack: RTCVideoTrack?
            second.changed = {
                if !attached, let remote = second.video(source: kind) {
                    renderedTrack = remote
                    remote.add(probe); attached = true
                }
            }
            if kind == "screen" { first.setScreen(track) } else { first.setCamera(track) }
            let sending = Task { @MainActor in
                for _ in 0..<220 {
                    if Task.isCancelled { return }
                    var buffer: CVPixelBuffer?
                    let result = CVPixelBufferCreate(kCFAllocatorDefault, 320, 240, kCVPixelFormatType_32BGRA,
                        [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary, &buffer)
                    if result == kCVReturnSuccess, let buffer {
                        CVPixelBufferLockBaseAddress(buffer, [])
                        if let address = CVPixelBufferGetBaseAddress(buffer) { memset(address, 100, CVPixelBufferGetBytesPerRow(buffer) * CVPixelBufferGetHeight(buffer)) }
                        CVPixelBufferUnlockBaseAddress(buffer, [])
                        let frame = RTCVideoFrame(buffer: RTCCVPixelBuffer(pixelBuffer: buffer), rotation: ._0,
                            timeStampNs: Int64(DispatchTime.now().uptimeNanoseconds))
                        source.capturer(capture, didCapture: frame)
                    }
                    try? await Task.sleep(for: .milliseconds(50))
                }
            }
            await fulfillment(of: [received], timeout: 20)
            print("Video run \(index), attached renderer: \(attached), remote tracks: \(second.tracks.keys.sorted())")
            for (name, peer) in [("sender", first), ("receiver", second)] {
                let report: RTCStatisticsReport = await withCheckedContinuation { continuation in
                    peer.connection.statistics { continuation.resume(returning: $0) }
                }
                for item in report.statistics.values where ["outbound-rtp", "inbound-rtp", "media-source", "codec"].contains(item.type) {
                    let fields = item.values.filter { ["kind", "mimeType", "frames", "framesEncoded", "framesDecoded", "framesSent", "framesReceived", "bytesSent", "bytesReceived", "qualityLimitationReason"].contains($0.key) }
                    print("Video run \(index), \(name) \(item.type): \(fields)")
                }
            }
            sending.cancel()
            renderedTrack?.remove(probe)
            renderedTrack = nil
            let stopped = expectation(description: "\(kind) is removed from the remote view")
            var removed = false
            second.changed = {
                if !removed && second.video(source: kind) == nil { removed = true; stopped.fulfill() }
            }
            if kind == "screen" { first.setScreen(nil) } else { first.setCamera(nil) }
            await fulfillment(of: [stopped], timeout: 5)
        }
    }
}
