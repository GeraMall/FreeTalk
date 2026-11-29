#if os(iOS)
import UIKit
import PushKit
import CallKit
import AVFoundation
import TRLKACore

@MainActor enum AppleApplicationRuntime {
    static let shared = AppleApplicationRuntimeStore()
}
@MainActor final class AppleApplicationRuntimeStore { let account = AccountStore() }

@MainActor final class AppleApplicationDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        let account = AppleApplicationRuntime.shared.account
        account.systemCalls.start()
        Task { await account.restore() }
        return true
    }
}

/// The OS adapter is retained before SwiftUI mounts, including a locked-screen cold launch.
@MainActor final class AppleSystemCalls: NSObject, IncomingCallSystem, IncomingCallService {
    private unowned let account: AccountStore
    private let provider: CXProvider
    private let controller = CXCallController()
    private var registry: PKPushRegistry?
    private lazy var calls = IncomingCallCoordinator(system: self, service: self)
    private var nativeID: UUID?
    private var nativeRoom: String?
    private var joined: (UUID, CheckedContinuation<Void, Error>)?
    private var startTask: Task<Void, Never>?
    private var registeredToken: String?
    private var token: String?
    private var registration: Task<Void, Never>?
    private var registrationGeneration = 0
    private var systemMuted = false
    private var accountEpoch = 0
    private var invitationEpochs: [UUID: (epoch: Int, received: Date)] = [:]
    private var enabled: Bool {
        #if DEBUG
        if PreviewFixtures.mode != nil { return false }
        #endif
        return true
    }

    init(account: AccountStore) {
        self.account = account
        let configuration = CXProviderConfiguration(localizedName: "TRLKA")
        configuration.supportsVideo = true
        configuration.maximumCallGroups = 1
        configuration.maximumCallsPerCallGroup = 1
        configuration.supportedHandleTypes = [.generic]
        configuration.includesCallsInRecents = false
        provider = CXProvider(configuration: configuration)
        super.init()
        provider.setDelegate(self, queue: .main)
        account.calls.onJoined = { [weak self] id in self?.completeJoin(id) }
        account.calls.onEnded = { [weak self] reason, id in self?.nativeEnded(reason, id: id) }
        account.calls.onMuted = { [weak self] muted in self?.updateSystemMute(muted) }
    }

    func start() {
        guard enabled, registry == nil else { return }
        let registry = PKPushRegistry(queue: .main)
        registry.delegate = self
        registry.desiredPushTypes = [.voIP]
        self.registry = registry
    }
    func signedIn() { start(); syncToken() }
    func signedOut() {
        accountEpoch += 1
        registrationGeneration += 1
        registration?.cancel(); registration = nil; registeredToken = nil
        calls.reset()
        // Server logout/session revocation independently invalidates device delivery.
        // Local logout must also work offline, without waiting for APNs or an HTTP delete.
    }
    func reconcile() { calls.reconcile(); syncToken() }

    func receiveForeground(_ message: [String: Any]) -> Bool {
        guard enabled, let user = account.user, let id = message["invitationId"] as? String else { return false }
        var value = message
        value["callUUID"] = id; value["recipientId"] = user.id
        guard let bytes = try? JSONSerialization.data(withJSONObject: value), let call = try? VoIPCall.decode(bytes) else { return false }
        if account.calls.active && nativeID != call.callUUID { return true }
        bindInvitation(call.callUUID)
        calls.receive(call, push: false, displayName: String(call.inviter.displayName.prefix(128)))
        return true
    }
    func resolved(_ message: [String: Any]) {
        guard let raw = message["invitationId"] as? String, let id = UUID(uuidString: raw), let status = message["status"] as? String else { return }
        calls.resolved(id: id, status: status)
    }

    private func receivePush(_ value: [AnyHashable: Any], completion: @escaping () -> Void) {
        let fallback = (value["callUUID"] as? String).flatMap(UUID.init(uuidString:)) ?? UUID()
        guard value["type"] as? String == "incoming-call",
              let data = try? JSONSerialization.data(withJSONObject: value),
              let call = try? VoIPCall.decode(data) else {
            // Legacy PushKit requires a CallKit report even for a stale/malformed delivery.
            report(id: fallback, name: "TRLKA") { [weak self] success in
                if success { self?.ended(id: fallback, reason: .failed) }
                completion()
            }
            return
        }
        let authenticated = account.phase == .signedIn && account.user?.id == call.recipientId
        let name = authenticated ? String(call.inviter.displayName.prefix(128)) : "TRLKA"
        if account.calls.active && nativeID != call.callUUID {
            report(id: call.callUUID, name: name) { [weak self] success in
                if success { self?.ended(id: call.callUUID, reason: .unanswered) }
                completion()
            }
            return
        }
        bindInvitation(call.callUUID)
        calls.receive(call, push: true, displayName: name, completion: completion)
    }

    private func bindInvitation(_ id: UUID) {
        invitationEpochs = invitationEpochs.filter { $0.value.received > Date().addingTimeInterval(-300) || $0.key == calls.currentID }
        if invitationEpochs[id] == nil { invitationEpochs[id] = (accountEpoch, Date()) }
    }
    private func ownsInvitation(_ id: UUID) -> Bool { invitationEpochs[id]?.epoch == accountEpoch }

    // MARK: IncomingCallSystem
    func report(id: UUID, name: String, completion: @escaping @MainActor (Bool) -> Void) {
        let update = CXCallUpdate()
        update.localizedCallerName = name
        update.remoteHandle = CXHandle(type: .generic, value: "TRLKA")
        update.hasVideo = false
        update.supportsHolding = false; update.supportsGrouping = false; update.supportsUngrouping = false; update.supportsDTMF = false
        provider.reportNewIncomingCall(with: id, update: update) { error in
            DispatchQueue.main.async { completion(error == nil) }
        }
    }
    func update(id: UUID, name: String) {
        let update = CXCallUpdate(); update.localizedCallerName = name
        provider.reportCall(with: id, updated: update)
    }
    func ended(id: UUID, reason: SystemCallEnd) {
        let mapped: CXCallEndedReason
        switch reason {
        case .failed: mapped = .failed
        case .remoteEnded: mapped = .remoteEnded
        case .unanswered: mapped = .unanswered
        case .answeredElsewhere: mapped = .answeredElsewhere
        case .declinedElsewhere: mapped = .declinedElsewhere
        }
        provider.reportCall(with: id, endedAt: Date(), reason: mapped)
    }

    // MARK: IncomingCallService
    func validate(_ call: VoIPCall) async throws -> AppleCallInvitation {
        try Task.checkCancellation()
        guard ownsInvitation(call.callUUID) else { throw CancellationError() }
        await account.restore()
        try Task.checkCancellation()
        guard ownsInvitation(call.callUUID) else { throw CancellationError() }
        guard let user = account.user, account.phase == .signedIn else {
            if account.phase == .unavailable { throw URLError(.networkConnectionLost) }
            throw APIError(status: 401, code: "NO_SESSION", message: "Войдите в TRLKA для ответа на звонки.")
        }
        guard user.id == call.recipientId else { throw APIError(status: 403, code: "WRONG_RECIPIENT", message: "Приглашение другого аккаунта.") }
        let value = try await account.client.appleCallInvitation(id: call.invitationId)
        try Task.checkCancellation()
        guard ownsInvitation(call.callUUID), account.user?.id == call.recipientId, value.callUUID == call.callUUID,
              value.id.lowercased() == call.invitationId.lowercased(), value.recipientId == call.recipientId,
              value.roomId == call.roomId else { throw APIError(status: 403, code: "INVALID_INVITATION", message: "Приглашение недоступно.") }
        return value
    }
    func answer(_ call: VoIPCall) async throws {
        let status = try await validate(call)
        guard status.status == "pending", let user = account.user, !account.calls.active else {
            throw APIError(status: 409, code: "CALL_UNAVAILABLE", message: "Этот звонок уже завершён или принят.")
        }
        if AVCaptureDevice.authorizationStatus(for: .audio) != .authorized {
            var authorized = false
            if UIApplication.shared.applicationState == .active { authorized = await AVCaptureDevice.requestAccess(for: .audio) }
            guard authorized else {
                let failure = APIError(status: 0, code: "MIC_PERMISSION", message: "Откройте TRLKA и разрешите доступ к микрофону для ответа на звонки.")
                account.error = failure.message
                throw failure
            }
        }
        let result = try await IncomingCallAdmission.respond(available: {
            ownsInvitation(call.callUUID) && account.user?.id == call.recipientId && calls.currentID == call.callUUID && !account.calls.active
        }, request: {
            try await account.client.respond(invitationID: call.invitationId, accept: true)
        })
        guard result.roomId == call.roomId else { throw APIError(status: 409, code: "CALL_CHANGED", message: "Приглашение изменилось.") }
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                joined = (call.callUUID, continuation); nativeID = call.callUUID; nativeRoom = call.roomId; systemMuted = false
                startTask = Task { [weak self] in
                    guard let self else { return }
                    guard calls.currentID == call.callUUID, nativeID == call.callUUID, !account.calls.active, !Task.isCancelled else {
                        failJoin(call.callUUID); return
                    }
                    await account.calls.start(user: user, join: result.roomId, attachedChatID: result.chatId, systemCallID: call.callUUID)
                    if nativeID == call.callUUID && (!account.calls.active || account.calls.systemCallID != call.callUUID) { failJoin(call.callUUID) }
                }
            }
        } onCancel: {
            Task { @MainActor [weak self] in self?.hangUp(id: call.callUUID) }
        }
    }
    func decline(_ call: VoIPCall) async {
        guard ownsInvitation(call.callUUID) else { return }
        await account.restore()
        guard ownsInvitation(call.callUUID), account.user?.id == call.recipientId, account.phase == .signedIn else { return }
        _ = try? await account.client.respond(invitationID: call.invitationId, accept: false)
    }
    func hangUp(id: UUID) {
        guard nativeID == id else { return }
        nativeID = nil; nativeRoom = nil
        startTask?.cancel(); startTask = nil
        failJoin(id)
        account.calls.endSystemCall(id: id)
    }
    private func completeJoin(_ joinedSystemID: UUID?) {
        guard let (id, continuation) = joined, joinedSystemID == id, account.calls.systemCallID == id,
              account.calls.roomID == nativeRoom, nativeID == id, calls.currentID == id else { return }
        joined = nil; continuation.resume()
    }
    private func failJoin(_ id: UUID) {
        guard let (pending, continuation) = joined, pending == id else { return }
        joined = nil; continuation.resume(throwing: CancellationError())
    }
    private func nativeEnded(_ reason: CallController.EndReason, id endedSystemID: UUID?) {
        guard let id = nativeID, endedSystemID == id else { return }
        nativeID = nil; nativeRoom = nil; failJoin(id)
        calls.nativeEnded(id: id, reason: reason == .failed ? .failed : .remoteEnded)
    }
    private func updateSystemMute(_ muted: Bool) {
        guard let id = nativeID, muted != systemMuted else { return }
        systemMuted = muted
        controller.request(CXTransaction(action: CXSetMutedCallAction(call: id, muted: muted))) { _ in }
    }

    private var pushEnvironment: String? {
        switch Bundle.main.object(forInfoDictionaryKey: "TRLKAAPNSEnvironment") as? String {
        case "development": return "sandbox"
        case "production": return "production"
        default: return nil
        }
    }
    private func syncToken() {
        guard enabled, account.phase == .signedIn, let user = account.user, let token, let environment = pushEnvironment else { return }
        let binding = "\(user.id):\(environment):\(token)"
        guard registeredToken != binding else { return }
        registrationGeneration += 1
        let expected = registrationGeneration
        registration?.cancel()
        registration = Task { [weak self] in
            guard let self else { return }
            for delay in [0, 2, 5, 15] {
                if delay > 0 { do { try await Task.sleep(for: .seconds(delay)) } catch { return } }
                guard expected == registrationGeneration, account.user?.id == user.id, !Task.isCancelled else { return }
                do {
                    _ = try await account.client.registerAppleVoIPDevice(token: token, environment: environment)
                    guard expected == registrationGeneration, account.user?.id == user.id else { return }
                    registeredToken = binding; return
                } catch { if Task.isCancelled { return } }
            }
        }
    }
}

extension AppleSystemCalls: PKPushRegistryDelegate {
    nonisolated func pushRegistry(_ registry: PKPushRegistry, didUpdate pushCredentials: PKPushCredentials, for type: PKPushType) {
        guard type == .voIP else { return }
        MainActor.assumeIsolated {
            token = pushCredentials.token.map { String(format: "%02x", $0) }.joined()
            registeredToken = nil; syncToken()
        }
    }
    nonisolated func pushRegistry(_ registry: PKPushRegistry, didInvalidatePushTokenFor type: PKPushType) {
        guard type == .voIP else { return }
        MainActor.assumeIsolated {
            let previous = token
            token = nil; registeredToken = nil; registrationGeneration += 1
            registration?.cancel(); registration = nil
            guard let previous, let user = account.user else { return }
            Task { [weak self] in
                guard let self, account.user?.id == user.id else { return }
                try? await account.client.unregisterAppleVoIPDevice(token: previous)
            }
        }
    }
    nonisolated func pushRegistry(_ registry: PKPushRegistry, didReceiveIncomingPushWith payload: PKPushPayload, for type: PKPushType, completion: @escaping () -> Void) {
        guard type == .voIP else { completion(); return }
        MainActor.assumeIsolated { receivePush(payload.dictionaryPayload, completion: completion) }
    }
}

extension AppleSystemCalls: CXProviderDelegate {
    nonisolated func providerDidReset(_ provider: CXProvider) {
        MainActor.assumeIsolated {
            let ownedAudio = nativeID != nil || !account.calls.active
            calls.reset()
            if ownedAudio { account.calls.systemAudioDidDeactivate(AVAudioSession.sharedInstance()) }
        }
    }
    nonisolated func provider(_ provider: CXProvider, perform action: CXAnswerCallAction) {
        MainActor.assumeIsolated {
            let seconds = max(0.1, min(25, action.timeoutDate.timeIntervalSinceNow - 1))
            calls.answer(id: action.callUUID, timeout: .seconds(seconds)) { success in
                guard !action.isComplete, action.timeoutDate > Date() else {
                    self.calls.actionTimedOut(id: action.callUUID); return
                }
                if success { action.fulfill() } else { action.fail() }
            }
        }
    }
    nonisolated func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
        MainActor.assumeIsolated { calls.userEnded(id: action.callUUID); action.fulfill() }
    }
    nonisolated func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
        MainActor.assumeIsolated {
            guard nativeID == action.callUUID else { action.fail(); return }
            systemMuted = action.isMuted; account.calls.setMuted(action.isMuted); action.fulfill()
        }
    }
    nonisolated func provider(_ provider: CXProvider, timedOutPerforming action: CXAction) {
        guard let action = action as? CXCallAction else { return }
        MainActor.assumeIsolated { calls.actionTimedOut(id: action.callUUID) }
    }
    nonisolated func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
        MainActor.assumeIsolated { account.calls.systemAudioDidActivate(audioSession) }
    }
    nonisolated func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
        MainActor.assumeIsolated { account.calls.systemAudioDidDeactivate(audioSession) }
    }
}
#endif
