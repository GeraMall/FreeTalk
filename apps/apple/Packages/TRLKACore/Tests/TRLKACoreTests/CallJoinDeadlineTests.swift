import XCTest
@testable import TRLKACore

@MainActor
private final class ControlledJoinDelay {
    var scheduled: (() -> Void)?
    var pending: [CheckedContinuation<Void, Never>] = []

    // Deliberately ignores cancellation to exercise late completions from an old call.
    func sleep(_ duration: Duration) async {
        await withCheckedContinuation { continuation in
            pending.append(continuation)
            scheduled?()
        }
    }

    func finishFirst() { pending.removeFirst().resume() }
}

final class CallJoinDeadlineTests: XCTestCase {
    @MainActor
    func testFirstJoinTimesOutExactlyOnce() async {
        let deadline = CallJoinDeadline()
        let expired = expectation(description: "First room handshake timed out")
        expired.assertForOverFulfill = true
        deadline.start(after: .milliseconds(10)) { expired.fulfill() }
        await fulfillment(of: [expired], timeout: 2)
        deadline.cancel()
    }

    @MainActor
    func testJoinedOrEndedCallIgnoresLateTimeout() async {
        let delay = ControlledJoinDelay()
        let started = expectation(description: "Deadline scheduled")
        delay.scheduled = { started.fulfill() }
        let deadline = CallJoinDeadline(sleep: delay.sleep)
        let expired = expectation(description: "Completed handshake must not end the call")
        expired.isInverted = true
        deadline.start { expired.fulfill() }
        await fulfillment(of: [started], timeout: 2)
        deadline.cancel()
        delay.finishFirst()
        await fulfillment(of: [expired], timeout: 0.1)
    }

    @MainActor
    func testPreviousAttemptCannotExpireReplacementCall() async {
        let delay = ControlledJoinDelay()
        let deadline = CallJoinDeadline(sleep: delay.sleep)
        let firstStarted = expectation(description: "Old attempt scheduled")
        delay.scheduled = { firstStarted.fulfill() }
        let oldExpired = expectation(description: "Old attempt must not affect the replacement")
        oldExpired.isInverted = true
        deadline.start { oldExpired.fulfill() }
        await fulfillment(of: [firstStarted], timeout: 2)

        let nextStarted = expectation(description: "Replacement scheduled")
        delay.scheduled = { nextStarted.fulfill() }
        let nextExpired = expectation(description: "Replacement has its own deadline")
        deadline.start { nextExpired.fulfill() }
        await fulfillment(of: [nextStarted], timeout: 2)
        delay.finishFirst()
        await fulfillment(of: [oldExpired], timeout: 0.1)
        delay.finishFirst()
        await fulfillment(of: [nextExpired], timeout: 2)
        deadline.cancel()
    }
}
