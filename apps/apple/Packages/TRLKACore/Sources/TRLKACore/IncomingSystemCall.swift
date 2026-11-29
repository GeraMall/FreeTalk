import Foundation

public struct VoIPCall: Decodable, Sendable {
    public let invitationId: String
    public let callUUID: UUID
    public let recipientId: String
    public let roomId: String
    public let inviter: IncomingCall.Inviter
    public let expiresAt: String
    public var expiry: Date? { WireDate.parse(expiresAt) }

    public static func decode(_ data: Data) throws -> Self {
        let value = try JSONDecoder().decode(Self.self, from: data)
        guard UUID(uuidString: value.invitationId) == value.callUUID,
              UUID(uuidString: value.recipientId) != nil,
              (try? RoomCode.parse(value.roomId)) == value.roomId, value.expiry != nil else {
            throw APIError(status: 0, code: "INVALID_CALL_PUSH", message: "Некорректное приглашение в звонок.")
        }
        return value
    }
}

public struct AppleCallInvitation: Decodable, Sendable {
    public let id: String
    public let callUUID: UUID
    public let recipientId: String
    public let status: String
    public let roomId: String
    public let chatId: String?
    public let inviter: IncomingCall.Inviter
    public let expiresAt: String
}

public enum SystemCallEnd: String, Sendable { case failed, remoteEnded, unanswered, answeredElsewhere, declinedElsewhere }

/// Recheck ownership after the server accepts: another local call may start while HTTP waits.
@MainActor public enum IncomingCallAdmission {
    public static func respond<Value>(available: () -> Bool, request: () async throws -> Value) async throws -> Value {
        guard available() else { throw CancellationError() }
        let result = try await request()
        try Task.checkCancellation()
        guard available() else { throw CancellationError() }
        return result
    }
}

@MainActor public protocol IncomingCallSystem: AnyObject {
    func report(id: UUID, name: String, completion: @escaping @MainActor (Bool) -> Void)
    func update(id: UUID, name: String)
    func ended(id: UUID, reason: SystemCallEnd)
}

@MainActor public protocol IncomingCallService: AnyObject {
    func validate(_ call: VoIPCall) async throws -> AppleCallInvitation
    /// Returns only after the authenticated room has acknowledged the join, before audio activation.
    func answer(_ call: VoIPCall) async throws
    func decline(_ call: VoIPCall) async
    func hangUp(id: UUID)
}

/// One logical incoming call owns every asynchronous validation, answer and expiry callback.
/// System reporting happens synchronously before authentication or any server request.
@MainActor public final class IncomingCallCoordinator {
    public enum Phase { case reporting, ringing, answering, connected }
    public private(set) var currentID: UUID?
    public private(set) var phase: Phase?
    private let system: any IncomingCallSystem
    private let service: any IncomingCallService
    private let now: () -> Date
    private let sleep: (Duration) async throws -> Void
    private var call: VoIPCall?
    private var generation = 0
    private var validation: Task<Void, Never>?
    private var answerTask: Task<Void, Never>?
    private var expiryTask: Task<Void, Never>?
    private var answerDeadline: Task<Void, Never>?
    private var answerCompletion: ((Bool) -> Void)?
    private var terminal: [UUID: (Date, SystemCallEnd)] = [:]

    public init(system: any IncomingCallSystem, service: any IncomingCallService,
                now: @escaping () -> Date = Date.init,
                sleep: @escaping (Duration) async throws -> Void = { try await Task.sleep(for: $0) }) {
        self.system = system; self.service = service; self.now = now; self.sleep = sleep
    }

    public func receive(_ incoming: VoIPCall, push: Bool, displayName: String = "TRLKA", completion done: @escaping () -> Void = {}) {
        var completed = false
        let completion: () -> Void = { if !completed { completed = true; done() } }
        terminal = terminal.filter { $0.value.0 > now() }
        let id = incoming.callUUID
        if currentID == id {
            // Legacy PushKit still requires a report for each delivery. An already-reported
            // UUID may return an error; that must never terminate the existing logical call.
            if push { system.report(id: id, name: displayName) { _ in completion() } }
            else { completion() }
            return
        }
        let rejected: SystemCallEnd? = terminal[id]?.1 ??
            (currentID != nil ? .unanswered : (incoming.expiry ?? .distantPast) <= now() ? .unanswered : nil)
        if let rejected {
            if push { system.report(id: id, name: "TRLKA") { [weak self] success in
                if success { self?.system.ended(id: id, reason: rejected) }
                completion()
            } } else { completion() }
            return
        }
        generation += 1
        let expected = generation
        currentID = id; call = incoming; phase = .reporting
        scheduleExpiry(incoming, generation: expected)
        system.report(id: id, name: displayName) { [weak self] success in
            completion()
            guard let self else { return }
            guard generation == expected, currentID == id else {
                if success { system.ended(id: id, reason: terminal[id]?.1 ?? .remoteEnded) }
                return
            }
            guard success else { finish(id, reason: .failed); return }
            if phase == .reporting { phase = .ringing; reconcile() }
        }
    }

    public func reconcile() {
        guard validation == nil, let call, let id = currentID, phase == .ringing else { return }
        let expected = generation
        validation = Task { [weak self] in
            guard let self else { return }
            defer { if generation == expected { validation = nil } }
            while !Task.isCancelled, generation == expected, currentID == id, phase == .ringing {
                do {
                    let status = try await service.validate(call)
                    guard generation == expected, currentID == id, phase == .ringing else { return }
                    if status.status != "pending" { resolved(id: id, status: status.status); return }
                    system.update(id: id, name: String(status.inviter.displayName.prefix(128)))
                } catch {
                    guard generation == expected else { return }
                    // A stale/unauthorized invitation cannot remain on the locked screen.
                    if let failure = error as? APIError, [400, 401, 403, 404, 409, 410].contains(failure.status) {
                        finish(id, reason: .remoteEnded); return
                    }
                    // Temporary network failures retain the short, bounded invitation.
                }
                do { try await sleep(.seconds(3)) } catch { return }
            }
        }
    }

    public func answer(id: UUID, timeout: Duration = .seconds(25), completion: @escaping (Bool) -> Void) {
        guard currentID == id, let call, phase == .ringing || phase == .reporting, answerCompletion == nil else { completion(false); return }
        phase = .answering; answerCompletion = completion
        validation?.cancel(); validation = nil
        expiryTask?.cancel(); expiryTask = nil
        let expected = generation
        answerDeadline = Task { [weak self] in
            guard let self else { return }
            do { try await sleep(timeout) } catch { return }
            guard generation == expected, phase == .answering else { return }
            finish(id, reason: .failed)
        }
        answerTask = Task { [weak self] in
            guard let self else { return }
            do {
                try await service.answer(call)
                guard generation == expected, currentID == id, phase == .answering, !Task.isCancelled else { return }
                phase = .connected
                answerDeadline?.cancel(); answerDeadline = nil
                let done = answerCompletion; answerCompletion = nil
                done?(true)
            } catch {
                guard generation == expected else { return }
                finish(id, reason: .failed)
            }
        }
    }

    public func resolved(id: UUID, status: String) {
        guard currentID == id else {
            if ["accepted", "declined", "missed"].contains(status) { terminal[id] = (now().addingTimeInterval(300), reason(status)) }
            return
        }
        if status == "accepted", phase == .answering || phase == .connected { return }
        guard status != "pending" else { return }
        finish(id, reason: reason(status))
    }

    public func userEnded(id: UUID) {
        guard currentID == id, let call else { return }
        let decline = phase == .ringing || phase == .reporting
        finish(id, reason: .remoteEnded)
        if decline { Task { await service.decline(call) } }
    }

    /// An OS-timed-out action must not subsequently be fulfilled or failed.
    public func actionTimedOut(id: UUID) {
        guard currentID == id else { return }
        answerCompletion = nil; finish(id, reason: .failed)
    }
    public func nativeEnded(id: UUID, reason: SystemCallEnd) { finish(id, reason: reason, stopMedia: false) }
    public func reset() { if let id = currentID { finish(id, reason: .failed) } }

    private func finish(_ id: UUID, reason: SystemCallEnd, stopMedia: Bool = true) {
        guard currentID == id else { return }
        let abandonedAnswer = phase == .answering ? call : nil
        generation += 1
        terminal[id] = (now().addingTimeInterval(300), reason)
        currentID = nil; call = nil; phase = nil
        validation?.cancel(); validation = nil; expiryTask?.cancel(); expiryTask = nil
        answerTask?.cancel(); answerTask = nil; answerDeadline?.cancel(); answerDeadline = nil
        let done = answerCompletion; answerCompletion = nil
        done?(false)
        system.ended(id: id, reason: reason)
        if stopMedia { service.hangUp(id: id) }
        if let abandonedAnswer { Task { await service.decline(abandonedAnswer) } }
    }
    private func reason(_ status: String) -> SystemCallEnd {
        status == "accepted" ? .answeredElsewhere : status == "declined" ? .declinedElsewhere : .remoteEnded
    }
    private func scheduleExpiry(_ call: VoIPCall, generation expected: Int) {
        let delay = min(120, max(0, (call.expiry ?? now()).timeIntervalSince(now())))
        expiryTask = Task { [weak self] in
            guard let self else { return }
            do { try await sleep(.seconds(delay)) } catch { return }
            guard generation == expected else { return }
            finish(call.callUUID, reason: .unanswered)
        }
    }
}
