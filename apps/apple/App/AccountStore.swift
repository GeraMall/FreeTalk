import SwiftUI
import TRLKACore
import AVFoundation

@MainActor @Observable
final class AccountStore {
    enum Phase { case restoring, signedOut, signedIn, unavailable }
    var phase: Phase = .restoring
    var user: AccountUser?
    var error: String?
    var working = false
    var needsEmailVerification = false
    let appearance = AppearanceSettings()
    let client: AccountClient
    let calls: CallController
    var incoming: IncomingCall?
    var revision = 0
    var chatListRevision = 0
    var chatRevisions: [String: Int] = [:]
    var socketRevision = 0
    var drafts: [String: String] = [:]
    struct Typist {
        let name: String
        let expiry: Date
    }
    private(set) var typists: [String: [String: Typist]] = [:]
    private let realtime = SocketChannel()
    private var expiryTask: Task<Void, Never>?
    private var ringtone: AVAudioPlayer?
    private var authGeneration = 0
    private var restoreTask: Task<Void, Never>?
    #if os(iOS)
    @ObservationIgnored lazy var systemCalls = AppleSystemCalls(account: self)
    #endif

    init() {
        // Build configuration only; never accept server addresses from deep links.
        let endpoint = Bundle.main.object(forInfoDictionaryKey: "TRLKAAPIBaseURL") as? String
        #if DEBUG
        if PreviewFixtures.mode != nil {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [PreviewProtocol.self]
            client = try! AccountClient(transport: URLSession(configuration: configuration), vault: PreviewVault())
        } else {
            client = try! AccountClient(baseURL: endpoint.flatMap(URL.init(string:)) ?? AccountClient.primaryURL, reserve: AccountClient.reserveURL)
        }
        #else
        client = try! AccountClient(baseURL: endpoint.flatMap(URL.init(string:)) ?? AccountClient.primaryURL, reserve: AccountClient.reserveURL)
        #endif
        calls = CallController(client: client)
        realtime.onMessage = { [weak self] in self?.receive($0) }
    }

    func restore() async {
        if phase == .signedIn || phase == .signedOut { return }
        if let restoreTask { await restoreTask.value; return }
        let task = Task { await performRestore() }
        restoreTask = task
        await task.value
        restoreTask = nil
    }

    private func performRestore() async {
        authGeneration += 1
        let expected = authGeneration
        phase = .restoring
        error = nil
        do {
            let restored = try await client.restore()
            guard expected == authGeneration else { return }
            user = restored
            #if DEBUG
            if PreviewFixtures.mode == "login" { user = nil }
            #endif
            phase = user == nil ? .signedOut : .signedIn
            if user != nil { await startRealtime() }
        } catch {
            guard expected == authGeneration else { return }
            self.error = error.localizedDescription
            phase = .unavailable
        }
    }

    private(set) var needsCaptcha = false
    func login(login: String, password: String, captchaToken: String? = nil) async {
        guard !working else { return }
        authGeneration += 1
        working = true
        error = nil
        needsEmailVerification = false; needsCaptcha = false
        defer { working = false }
        do {
            user = try await client.login(login: login, password: password, captchaToken: captchaToken)
            phase = .signedIn
            await startRealtime()
        } catch let error as APIError where error.code == "EMAIL_NOT_VERIFIED" {
            needsEmailVerification = true
        } catch let error as APIError where error.code == "CAPTCHA_REQUIRED" {
            needsCaptcha = true
        } catch { self.error = error.localizedDescription }
    }

    func verifyEmail(_ email: String, code: String) async throws {
        authGeneration += 1
        user = try await client.verifyEmail(email: email, code: code)
        error = nil
        needsEmailVerification = false
        phase = .signedIn
        await startRealtime()
    }

    func logout() async {
        guard !working else { return }
        authGeneration += 1
        working = true
        defer { working = false }
        clearSessionActivity()
        do { try await client.logout() }
        catch { /* Local tokens were cleared before the server request. */ }
        showLogin()
    }

    func deleteAccount(password: String) async throws {
        guard !working, phase == .signedIn else { throw CancellationError() }
        working = true
        defer { working = false }
        try await client.deleteAccount(password: password)
        clearSessionActivity()
        showLogin()
    }

    #if os(iOS)
    func block(userID: String, chatID: String) async throws {
        try await client.block(userID: userID)
        if calls.chatID == chatID { calls.end() }
        drafts[chatID] = nil
        typists[chatID] = nil
        chatListRevision += 1
        revision += 1
    }
    #endif

    private func clearSessionActivity() {
        #if os(iOS)
        systemCalls.signedOut()
        #endif
        calls.end(); realtime.stop(); clearIncoming()
        drafts.removeAll(); chatRevisions.removeAll(); typists.removeAll()
    }

    private func showLogin() {
        user = nil
        error = nil
        phase = .signedOut
    }

    private func startRealtime() async {
        let expected = authGeneration
        await client.setSessionExpiredHandler { [weak self] in
            guard let self, authGeneration == expected, phase == .signedIn else { return }
            authGeneration += 1
            clearSessionActivity()
            showLogin()
            error = "Срок входа истёк. Войдите в аккаунт снова."
        }
        guard expected == authGeneration, phase == .signedIn else { return }
        #if os(iOS)
        systemCalls.signedIn()
        #endif
        #if DEBUG
        if PreviewFixtures.mode != nil {
            if ["call", "call-video", "call-screen", "call-direct", "call-direct-video", "minimized"].contains(PreviewFixtures.mode ?? "") {
                calls.roomID = "ABCDEFGHJKLM"; calls.selfID = PreviewFixtures.userID; calls.title = "Комната с друзьями"
                calls.participants = PreviewFixtures.participants; calls.phase = .connected; calls.presented = PreviewFixtures.mode != "minimized"
                calls.tablet = ["revision": 1, "open": true, "region": "RU", "canPlayPoker": false]
                let sample: [String: Any] = ["id": PreviewFixtures.chatID, "participantId": PreviewFixtures.friendID,
                                            "senderName": "Макс", "text": "Сообщение из комнаты", "timestamp": 1_780_000_000_000.0]
                calls.roomChat.join(snapshot: ["roomChatVersion": 2, "roomChatMessages": [sample]], socketURL: nil, selfID: calls.selfID)
                if PreviewFixtures.mode == "call-video" || PreviewFixtures.mode == "call-screen" { calls.installPreviewCamera() }
                if PreviewFixtures.mode == "call-screen" { calls.installPreviewScreen(for: PreviewFixtures.friendID) }
                if PreviewFixtures.mode?.hasPrefix("call-direct") == true {
                    calls.attachPreviewChat(PreviewFixtures.chat)
                    if PreviewFixtures.mode == "call-direct-video" {
                        calls.installPreviewCamera()
                        calls.togglePreviewRemoteCamera(PreviewFixtures.friendID)
                    }
                }
            }
            return
        }
        #endif
        realtime.start(url: { [client] in
            try await client.readyEndpoint()
            return await client.realtimeURL()
        }, roomHeartbeat: false) { [client] in
            ["type": "authenticate", "token": try await client.realtimeToken()]
        }
    }

    private func receive(_ message: [String: Any]) {
        let type = message["type"] as? String
        if type == "ready" {
            typists.removeAll(); realtime.send(["type": "presence", "status": "online"])
            revision += 1; chatListRevision += 1; socketRevision += 1
            #if os(iOS)
            systemCalls.reconcile()
            #endif
            return
        }
        if type == "incoming-call", let data = try? JSONSerialization.data(withJSONObject: message),
           let invitation = try? JSONDecoder().decode(IncomingCall.self, from: data),
           let until = WireDate.parse(invitation.expiresAt), until > Date() {
            #if os(iOS)
            if systemCalls.receiveForeground(message) { return }
            #endif
            clearIncoming(); incoming = invitation
            if !calls.active, let url = Bundle.main.url(forResource: "incoming-call", withExtension: "wav") {
                ringtone = try? AVAudioPlayer(contentsOf: url); ringtone?.numberOfLoops = -1; ringtone?.play()
            }
            expiryTask = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(min(120, until.timeIntervalSinceNow))) } catch { return }
                self?.clearIncoming()
            }
        }
        if type == "call-invitation-resolved" {
            #if os(iOS)
            systemCalls.resolved(message)
            #endif
            if message["invitationId"] as? String == incoming?.invitationId { clearIncoming() }
        }
        if type == "call-invitation-resolved", let id = message["inviteeId"] as? String,
           let room = message["roomId"] as? String, let invitationID = message["invitationId"] as? String,
           ["declined", "missed"].contains(message["status"] as? String ?? "") {
            calls.removeWaiting(id, room: room, invitationID: invitationID)
        }
        switch type {
        case "chat-typing":
            guard let chatID = message["chatId"] as? String, let userID = message["userId"] as? String,
                  userID != user?.id, let name = message["name"] as? String,
                  let millis = message["expiresAt"] as? Double else { return }
            let now = Date()
            var current = typists[chatID, default: [:]].filter { $0.value.expiry > now }
            current[userID] = millis > 0 ? Typist(name: name, expiry: now.addingTimeInterval(5)) : nil
            typists[chatID] = current.isEmpty ? nil : current
        case "chat-removed":
            if let id = message["chatId"] as? String { drafts[id] = nil; chatRevisions[id, default: 0] += 1 }
            chatListRevision += 1
        case "chat-updated", "message-created", "message-updated", "message-deleted", "message-pin-updated", "message-reactions-updated":
            if let id = message["chatId"] as? String { chatRevisions[id, default: 0] += 1 }
            if type != "message-pin-updated" && type != "message-reactions-updated" { chatListRevision += 1 }
        case "friends-updated", "presence-updated", "call-invitation-resolved", "incoming-call": revision += 1
        default: break
        }
    }

    private func clearIncoming() {
        expiryTask?.cancel(); expiryTask = nil; incoming = nil; ringtone?.stop(); ringtone = nil
    }

    func answerIncoming(accept: Bool) async {
        guard let incoming, let user else { return }
        if accept && calls.active { error = "Сначала завершите текущий звонок."; return }
        clearIncoming()
        do {
            let result = try await client.respond(invitationID: incoming.invitationId, accept: accept)
            if accept { await calls.start(user: user, join: result.roomId, attachedChatID: result.chatId) }
        } catch { self.error = error.localizedDescription }
    }
}
