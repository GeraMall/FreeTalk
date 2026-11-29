import AppKit
import CoreAudio
import Darwin
import Foundation

// This executable is built only by the test runner. Production exposes neither
// the probe command nor this program; the bridge source is compiled unchanged.
typealias NativeCallback = @convention(c) (UnsafePointer<CChar>) -> Void
typealias NativeInitialize = @convention(c) (NativeCallback, UnsafePointer<UInt8>, Int) -> Void
typealias NativeCommand = @convention(c) (UnsafePointer<CChar>) -> Void
var initializeBridge: NativeInitialize!
var commandBridge: NativeCommand!

final class EventLog {
    let lock = NSLock()
    var values: [[String: Any]] = []
    func append(_ event: [String: Any]) { lock.lock(); values.append(event); lock.unlock() }
    func read() -> [[String: Any]] { lock.lock(); defer { lock.unlock() }; return values }
}
let events = EventLog()
let callback: @convention(c) (UnsafePointer<CChar>) -> Void = { pointer in
    if let data = String(cString: pointer).data(using: .utf8),
       let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        events.append(object)
    }
}

struct HarnessFailure: Error, CustomStringConvertible {
    let description: String
}
func require(_ condition: @autoclosure () -> Bool, _ message: String) throws {
    if !condition() { throw HarnessFailure(description: message) }
}
func pump(_ seconds: TimeInterval) {
    let end = Date().addingTimeInterval(seconds)
    while Date() < end { RunLoop.current.run(until: min(end, Date().addingTimeInterval(0.01))) }
}
func send(_ value: [String: Any]) throws {
    let data = try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
    String(decoding: data, as: UTF8.self).withCString { commandBridge($0) }
}
var requestID = 100
func response(_ kind: String, command: [String: Any], timeout: TimeInterval = 3) throws -> [String: Any] {
    requestID += 1
    let id = requestID
    var payload = command
    payload["requestId"] = id
    try send(payload)
    let deadline = Date().addingTimeInterval(timeout)
    repeat {
        if let value = events.read().last(where: { $0["kind"] as? String == kind && ($0["requestId"] as? NSNumber)?.intValue == id }) { return value }
        pump(0.01)
    } while Date() < deadline
    throw HarnessFailure(description: "No \(kind) callback for request \(id)")
}
func snapshot() throws -> [String: Any] { try response("probe", command: ["kind": "probe"]) }
func notifications(_ id: String) throws -> [String] {
    let value = try response("probe-notifications", command: ["kind": "probe-notifications"])
    let identifiers = (value["pendingIds"] as? [String] ?? []) + (value["deliveredIds"] as? [String] ?? [])
    return identifiers.filter { $0.hasPrefix("trlka-incoming-" + id + ".") }
}
func activeID(_ value: [String: Any]) -> String? { value["activeId"] as? String }
func activeCount(_ value: [String: Any]) -> Int { (value["activeCount"] as? NSNumber)?.intValue ?? -1 }
func flag(_ value: [String: Any], _ name: String) -> Bool { value[name] as? Bool ?? false }
func currentTime(_ value: [String: Any]) -> Double { (value["currentTime"] as? NSNumber)?.doubleValue ?? -1 }
func hasOutputDevice() -> Bool {
    var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice,
                                            mScope: kAudioObjectPropertyScopeGlobal,
                                            mElement: kAudioObjectPropertyElementMain)
    var device = AudioDeviceID(kAudioObjectUnknown)
    var size = UInt32(MemoryLayout<AudioDeviceID>.size)
    return AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device) == noErr && device != kAudioObjectUnknown
}
let user = "11111111-1111-4111-8111-111111111111"
let otherUser = "22222222-2222-4222-8222-222222222222"
let scope = "mac-native-harness-account"
let a = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
let b = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
let c = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
func incoming(_ id: String, expires: Date, asUser: String = user, onScope: String = scope) throws {
    try send(["kind": "incoming", "userId": asUser, "scope": onScope,
              "invitationId": id, "displayName": "Native call test",
              "expiresAtMs": Int64(expires.timeIntervalSince1970 * 1000)])
}
var checks: [[String: Any]] = []
func passed(_ name: String) { checks.append(["name": name, "status": "passed"]) }
var report: [String: Any] = [
    "schemaVersion": 1,
    "scope": "Exact production Swift ABI in isolated hidden test bundle; Rust WebSocket tests run separately",
    "physicalScreenLockTested": false,
    "notificationPermissionRequested": false,
    "audibleOutputVerifiedByHuman": false,
]
let output = CommandLine.arguments.count > 1 ? URL(fileURLWithPath: CommandLine.arguments[1]) : URL(fileURLWithPath: "native-call-report.json")
var exitCode: Int32 = 0
let application = NSApplication.shared
application.setActivationPolicy(.accessory)
application.finishLaunching()
application.hide(nil)
let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 320, height: 200), styleMask: [.titled], backing: .buffered, defer: false)
window.orderOut(nil)
do {
    guard let process = dlopen(nil, RTLD_NOW),
          let initialize = dlsym(process, "trlka_calls_initialize"),
          let command = dlsym(process, "trlka_calls_command") else { throw HarnessFailure(description: "Production C ABI exports are missing") }
    initializeBridge = unsafeBitCast(initialize, to: NativeInitialize.self)
    commandBridge = unsafeBitCast(command, to: NativeCommand.self)
    guard let wav = Bundle.main.url(forResource: "incoming-call", withExtension: "wav") else { throw HarnessFailure(description: "Bundled production ringtone missing") }
    let bytes = try Data(contentsOf: wav)
    try require(NSSound(data: bytes) != nil, "Production WAV cannot be decoded by NSSound")
    bytes.withUnsafeBytes { memory in initializeBridge(callback, memory.bindMemory(to: UInt8.self).baseAddress!, memory.count) }
    let permission = try response("permission", command: ["kind": "permission", "request": false])
    let authorization = permission["authorization"] as? String ?? "unknown"
    report["notificationAuthorization"] = authorization
    try require(!window.isVisible, "Test window unexpectedly visible")
    report["hiddenWindow"] = true
    passed("Bridge initialization and permission query do not open a window")

    try send(["kind": "configure", "userId": user, "soundEnabled": true, "volume": 0.2])
    try send(["kind": "transport", "userId": user, "scope": scope, "connected": true])
    var state = try snapshot()
    try require(flag(state, "activity"), "Configured account has no activity assertion")
    try require(activeCount(state) == 0, "Configuration created an unsolicited call")
    passed("Configured account retains activity without a pending call")

    let expiry = Date().addingTimeInterval(2)
    try incoming(a, expires: expiry)
    state = try snapshot()
    try require(activeID(state) == a && activeCount(state) == 1, "Incoming call did not become active")
    let outputAvailable = hasOutputDevice()
    report["defaultAudioOutputAvailable"] = outputAvailable
    if outputAvailable {
        try require(flag(state, "playing"), "NSSound did not play despite an available output device")
        let firstTime = currentTime(state)
        var advanced = false
        for _ in 0..<4 {
            pump(0.12)
            state = try snapshot()
            advanced = advanced || currentTime(state) != firstTime
        }
        try require(advanced && currentTime(state) >= 0, "NSSound playback time never advanced")
        passed("Real NSSound playback starts and progresses while the window is hidden")
    } else {
        checks.append(["name": "Real NSSound playback progress", "status": "unavailable", "reason": "Hosted runner has no default audio output; no claim of audible playback"])
    }
    try incoming(a, expires: Date().addingTimeInterval(20))
    state = try snapshot()
    try require(activeCount(state) == 1 && activeID(state) == a, "Duplicate call created multiple alerts")
    pump(max(0, expiry.timeIntervalSinceNow) + 0.25)
    state = try snapshot()
    try require(activeCount(state) == 0 && !flag(state, "playing"), "Duplicate delivery extended expiry or native timer did not stop playback")
    try require(events.read().contains(where: { $0["kind"] as? String == "expired" && $0["invitationId"] as? String == a }), "Native expiry callback missing")
    passed("Duplicate invitation preserves original native expiry and stops sound without JS")

    try incoming(b, expires: Date().addingTimeInterval(10))
    let canNotify = ["authorized", "provisional"].contains(authorization)
    var notificationObserved = false
    if canNotify {
        let deadline = Date().addingTimeInterval(2)
        repeat {
            notificationObserved = !(try notifications(b)).isEmpty
            if notificationObserved { break }
            pump(0.1)
        } while Date() < deadline
    }
    try send(["kind": "resolve", "invitationId": a])
    state = try snapshot()
    try require(activeID(state) == b, "Old resolution stopped the new call")
    try send(["kind": "resolve", "invitationId": b])
    state = try snapshot()
    try require(activeCount(state) == 0 && !flag(state, "playing"), "Matching resolution did not stop the call")
    passed("Stale resolution preserves the latest call; matching resolution stops it")
    pump(0.2)
    let remaining = try notifications(b)
    try require(remaining.isEmpty, "Resolved call remains pending or delivered in Notification Center")
    if notificationObserved {
        passed("Actual pending/delivered notification is removed after call resolution")
    } else {
        checks.append(["name": "Notification Center delivery and removal", "status": "unavailable",
                       "reason": canNotify ? "The OS did not expose a delivered/pending notification; no visual-delivery claim" : "Isolated test identity has no notification authorization; no prompt was requested"])
    }

    try incoming(a, expires: Date().addingTimeInterval(0.4))
    try incoming(c, expires: Date().addingTimeInterval(10))
    pump(0.7)
    state = try snapshot()
    try require(activeID(state) == c && activeCount(state) == 1, "Old expiry stopped the replacement call")
    try send(["kind": "transport", "userId": user, "scope": scope, "connected": false])
    state = try snapshot()
    try require(activeCount(state) == 0 && !flag(state, "playing"), "Transport loss left a ringing call")
    passed("Replacement invalidates old expiry; matching transport loss stops the alert")

    try send(["kind": "transport", "userId": user, "scope": scope, "connected": true])
    try incoming(c, expires: Date().addingTimeInterval(-1))
    try incoming("not-a-uuid", expires: Date().addingTimeInterval(10))
    try incoming(c, expires: Date().addingTimeInterval(90))
    try incoming(c, expires: Date().addingTimeInterval(10), asUser: otherUser)
    try incoming(c, expires: Date().addingTimeInterval(10), onScope: "old-account-socket")
    state = try snapshot()
    try require(activeCount(state) == 0, "Expired or unrelated account/scope call rang")
    passed("Malformed, unbounded, expired and stale account/transport invitations are rejected")

    try incoming(b, expires: Date().addingTimeInterval(10))
    try send(["kind": "configure", "userId": NSNull(), "soundEnabled": true, "volume": 0.2])
    try incoming(c, expires: Date().addingTimeInterval(10))
    state = try snapshot()
    try require(activeCount(state) == 0 && !flag(state, "playing") && !flag(state, "activity"), "Logout failed to release sound/activity or accepted an old callback")
    passed("Logout releases native state and ignores subsequent old-account input")
    try send(["kind": "shutdown"])
    pump(0.1)
    report["status"] = "passed"
} catch {
    report["status"] = "failed"
    report["error"] = String(describing: error)
    exitCode = 1
    if commandBridge != nil { try? send(["kind": "shutdown"]) }
    pump(0.05)
}
report["checks"] = checks
report["events"] = events.read()
do {
    let json = try JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys])
    try json.write(to: output, options: .atomic)
    print(String(decoding: json, as: UTF8.self))
} catch {
    fputs("Unable to write native test evidence: \(error)\n", stderr)
    exitCode = 1
}
exit(exitCode)
