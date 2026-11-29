import XCTest
@testable import TRLKACore

@MainActor private final class FakeCallSystem: IncomingCallSystem {
    var events: [String] = []
    var reports: [(UUID, @MainActor (Bool) -> Void)] = []
    var endReasons: [SystemCallEnd] = []
    func report(id: UUID, name: String, completion: @escaping @MainActor (Bool) -> Void) {
        events.append("report"); reports.append((id, completion))
    }
    func update(id: UUID, name: String) { events.append("update") }
    func ended(id: UUID, reason: SystemCallEnd) { events.append("end"); endReasons.append(reason) }
}

@MainActor private final class FakeCallService: IncomingCallService {
    var validations = 0
    var answers = 0
    var ended: [UUID] = []
    var declines = 0
    var validationError: Error?
    var answerError: Error?
    var status: AppleCallInvitation!
    var onValidate: (() -> Void)?
    var onAnswer: (() -> Void)?
    var onDecline: (() -> Void)?
    var answerContinuation: CheckedContinuation<Void, Error>?
    func validate(_ call: VoIPCall) async throws -> AppleCallInvitation {
        validations += 1; onValidate?()
        if let validationError { throw validationError }
        return status
    }
    func answer(_ call: VoIPCall) async throws {
        answers += 1
        if let answerError { onAnswer?(); throw answerError }
        try await withCheckedThrowingContinuation { answerContinuation = $0; onAnswer?() }
    }
    func decline(_ call: VoIPCall) async { declines += 1; onDecline?() }
    func hangUp(id: UUID) { ended.append(id) }
    func completeAnswer() { let pending = answerContinuation; answerContinuation = nil; pending?.resume() }
}

final class IncomingSystemCallTests: XCTestCase {
    private let id = "11111111-1111-4111-8111-111111111111"
    private let recipient = "22222222-2222-4222-8222-222222222222"
    private func payload(expires: String = "2099-01-01T00:00:00Z") -> Data {
        Data("{\"invitationId\":\"\(id)\",\"callUUID\":\"\(id)\",\"recipientId\":\"\(recipient)\",\"roomId\":\"ABCDEFGHJKLM\",\"inviter\":{\"displayName\":\"Макс\"},\"expiresAt\":\"\(expires)\"}".utf8)
    }
    @MainActor private func fixture() throws -> (IncomingCallCoordinator, FakeCallSystem, FakeCallService, VoIPCall) {
        let ui = FakeCallSystem(), server = FakeCallService()
        let call = try VoIPCall.decode(payload())
        server.status = try JSONDecoder().decode(AppleCallInvitation.self, from: Data("{\"id\":\"\(id)\",\"callUUID\":\"\(id)\",\"recipientId\":\"\(recipient)\",\"roomId\":\"ABCDEFGHJKLM\",\"status\":\"pending\",\"inviter\":{\"displayName\":\"Макс\"},\"expiresAt\":\"2099-01-01T00:00:00Z\"}".utf8))
        return (IncomingCallCoordinator(system: ui, service: server), ui, server, call)
    }

    @MainActor func testColdPushReportsBeforeServerWorkAndCompletesOnce() async throws {
        let (calls, ui, server, call) = try fixture()
        defer { calls.reset() }
        var completions = 0
        calls.receive(call, push: true) { completions += 1 }
        XCTAssertEqual(ui.events, ["report"])
        XCTAssertEqual(server.validations, 0)
        XCTAssertEqual(completions, 0)
        let validated = expectation(description: "Background authentication/status check")
        server.onValidate = { validated.fulfill() }
        ui.reports[0].1(true)
        ui.reports[0].1(true)
        XCTAssertEqual(completions, 1)
        await fulfillment(of: [validated], timeout: 2)
        XCTAssertEqual(calls.phase, .ringing)
    }

    @MainActor func testDuplicatePushAndRealtimeDoNotEndExistingCall() throws {
        let (calls, ui, _, call) = try fixture()
        defer { calls.reset() }
        calls.receive(call, push: false)
        ui.reports[0].1(true)
        calls.receive(call, push: false)
        XCTAssertEqual(ui.reports.count, 1)
        var completed = false
        calls.receive(call, push: true) { completed = true }
        XCTAssertEqual(ui.reports.count, 2)
        ui.reports[1].1(false) // CallKit UUID already exists.
        XCTAssertTrue(completed)
        XCTAssertEqual(calls.currentID, call.callUUID)
        XCTAssertTrue(ui.endReasons.isEmpty)
    }

    @MainActor func testCancellationBeforeReportCompletionCannotResurrectCall() throws {
        let (calls, ui, server, call) = try fixture()
        calls.receive(call, push: true)
        calls.resolved(id: call.callUUID, status: "missed")
        ui.reports[0].1(true)
        XCTAssertNil(calls.currentID)
        XCTAssertEqual(server.validations, 0)
        XCTAssertEqual(ui.endReasons.last, .remoteEnded)
        calls.receive(call, push: true)
        ui.reports[1].1(true)
        XCTAssertNil(calls.currentID)
    }

    @MainActor func testExpiredPushStillReportsButNeverAuthenticatesOrAnswers() throws {
        let (calls, ui, server, _) = try fixture()
        let expired = try VoIPCall.decode(payload(expires: "2020-01-01T00:00:00Z"))
        calls.receive(expired, push: true)
        XCTAssertEqual(ui.events, ["report"])
        ui.reports[0].1(true)
        XCTAssertEqual(ui.endReasons, [.unanswered])
        XCTAssertEqual(server.validations, 0)
        XCTAssertEqual(server.answers, 0)
    }

    @MainActor func testAnswerWaitsForRoomJoinAndOwnAcceptedEventDoesNotEndIt() async throws {
        let (calls, ui, server, call) = try fixture()
        defer { calls.reset() }
        calls.receive(call, push: true); ui.reports[0].1(true)
        let starting = expectation(description: "Native authenticated answer started")
        server.onAnswer = { starting.fulfill() }
        var result: Bool?
        let fulfilled = expectation(description: "Signaling room acknowledged, action fulfilled")
        calls.answer(id: call.callUUID) { result = $0; fulfilled.fulfill() }
        await fulfillment(of: [starting], timeout: 2)
        calls.resolved(id: call.callUUID, status: "accepted")
        XCTAssertNil(result)
        XCTAssertEqual(calls.phase, .answering)
        server.completeAnswer()
        await fulfillment(of: [fulfilled], timeout: 2)
        XCTAssertEqual(result, true)
        XCTAssertEqual(calls.phase, .connected)
    }

    @MainActor func testAnotherDeviceAnswerClosesUnansweredSystemCall() throws {
        let (calls, ui, _, call) = try fixture()
        calls.receive(call, push: true); ui.reports[0].1(true)
        calls.resolved(id: call.callUUID, status: "accepted")
        XCTAssertNil(calls.currentID)
        XCTAssertEqual(ui.endReasons.last, .answeredElsewhere)
    }

    @MainActor func testTimedOutActionIsNeverCompletedByLateAnswer() async throws {
        let (calls, ui, server, call) = try fixture()
        calls.receive(call, push: true); ui.reports[0].1(true)
        let starting = expectation(description: "Answer pending")
        server.onAnswer = { starting.fulfill() }
        let completed = expectation(description: "OS-timed-out action must not be fulfilled or failed")
        completed.isInverted = true
        calls.answer(id: call.callUUID) { _ in completed.fulfill() }
        await fulfillment(of: [starting], timeout: 2)
        calls.actionTimedOut(id: call.callUUID)
        server.completeAnswer()
        await fulfillment(of: [completed], timeout: 0.1)
        XCTAssertNil(calls.currentID)
        XCTAssertEqual(server.ended, [call.callUUID])
    }

    @MainActor func testLogoutDuringAnswerFailsOnceAndIgnoresLateJoin() async throws {
        let (calls, ui, server, call) = try fixture()
        calls.receive(call, push: true); ui.reports[0].1(true)
        let starting = expectation(description: "Answer pending")
        server.onAnswer = { starting.fulfill() }
        var results: [Bool] = []
        calls.answer(id: call.callUUID) { results.append($0) }
        await fulfillment(of: [starting], timeout: 2)
        calls.reset()
        server.completeAnswer()
        await Task.yield()
        XCTAssertEqual(results, [false])
        XCTAssertNil(calls.currentID)
    }

    @MainActor func testWrongRecipientStatusEndsCallWithoutAnswering() async throws {
        let (calls, ui, server, call) = try fixture()
        server.validationError = APIError(status: 403, code: "WRONG_RECIPIENT", message: "Other account")
        let checked = expectation(description: "Recipient checked")
        server.onValidate = { checked.fulfill() }
        calls.receive(call, push: true); ui.reports[0].1(true)
        await fulfillment(of: [checked], timeout: 2)
        XCTAssertNil(calls.currentID)
        XCTAssertEqual(server.answers, 0)
    }

    func testPushRejectsMismatchedUUIDAndMalformedRoom() throws {
        let text = String(decoding: payload(), as: UTF8.self)
        XCTAssertThrowsError(try VoIPCall.decode(Data(text.replacingOccurrences(of: "\"callUUID\":\"\(id)\"", with: "\"callUUID\":\"\(recipient)\"").utf8)))
        XCTAssertThrowsError(try VoIPCall.decode(Data(text.replacingOccurrences(of: "ABCDEFGHJKLM", with: "https://bad.invalid").utf8)))
    }

    @MainActor func testOutgoingCallStartingDuringAcceptPreventsIncomingMediaClaim() async {
        var activeOutgoingCall = false
        var mediaStarts = 0
        var response: CheckedContinuation<String, Never>?
        let requestStarted = expectation(description: "Accept POST is in flight")
        let pending = Task {
            do {
                _ = try await IncomingCallAdmission.respond(available: { !activeOutgoingCall }, request: {
                    await withCheckedContinuation { response = $0; requestStarted.fulfill() }
                })
                mediaStarts += 1
                XCTFail("A delayed incoming answer must not claim the outgoing call")
            } catch {}
        }
        await fulfillment(of: [requestStarted], timeout: 2)
        activeOutgoingCall = true
        response?.resume(returning: "accepted")
        await pending.value
        XCTAssertEqual(mediaStarts, 0)
        XCTAssertTrue(activeOutgoingCall)
    }

    @MainActor func testProviderFailureStillCompletesPushAndLeavesNoCall() throws {
        let (calls, ui, server, call) = try fixture()
        var completed = 0
        calls.receive(call, push: true) { completed += 1 }
        ui.reports[0].1(false)
        XCTAssertEqual(completed, 1)
        XCTAssertNil(calls.currentID)
        XCTAssertEqual(server.validations, 0)
    }

    @MainActor func testFailedAcceptedAnswerCompensatesWithoutLeavingCallerWaiting() async throws {
        let (calls, ui, server, call) = try fixture()
        calls.receive(call, push: true); ui.reports[0].1(true)
        server.answerError = APIError(status: 0, code: "MIC_PERMISSION", message: "Unlock and grant microphone access")
        let declined = expectation(description: "Abandoned answer is declined using the captured invitation")
        server.onDecline = { declined.fulfill() }
        var result: Bool?
        calls.answer(id: call.callUUID) { result = $0 }
        await fulfillment(of: [declined], timeout: 2)
        XCTAssertEqual(result, false)
        XCTAssertNil(calls.currentID)
        XCTAssertEqual(server.declines, 1)
        XCTAssertEqual(ui.endReasons.last, .failed)
    }
}
