import XCTest
@testable import TRLKACore

private final class MemoryVault: SessionVault, @unchecked Sendable {
    private let lock = NSLock()
    private var token: String?
    init(_ token: String? = nil) { self.token = token }
    func read() -> String? { lock.lock(); defer { lock.unlock() }; return token }
    func write(_ token: String) { lock.lock(); defer { lock.unlock() }; self.token = token }
    func clear() { lock.lock(); defer { lock.unlock() }; token = nil }
}

private final class StubProtocol: URLProtocol, @unchecked Sendable {
    static var handle: ((URLRequest) throws -> (Int, String))?
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        do {
            let (status, body) = try Self.handle!(request)
            let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil,
                                           headerFields: ["Content-Type": "application/json"])!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(body.utf8))
            client?.urlProtocolDidFinishLoading(self)
        } catch { client?.urlProtocol(self, didFailWithError: error) }
    }
    override func stopLoading() {}
}

final class AccountClientTests: XCTestCase {
    private let sessionJSON = #"{"accessToken":"access-new","refreshToken":"refresh-new","accessExpiresAt":"2026-11-02T00:00:00Z","refreshExpiresAt":"2026-12-01T00:00:00Z"}"#
    private let userJSON = #"{"id":"u1","username":"german","displayName":"Очень длинное имя пользователя","avatarUrl":null,"bio":null}"#

    private func client(vault: MemoryVault) throws -> AccountClient {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubProtocol.self]
        return try AccountClient(transport: URLSession(configuration: configuration), vault: vault)
    }

    override func tearDown() { StubProtocol.handle = nil; super.tearDown() }

    func testPasswordResetCanRecoverAfterExpiredCodeWithoutCreatingSession() async throws {
        let vault = MemoryVault()
        let api = try client(vault: vault)
        let explanation = "Код неверный, истёк или исчерпаны попытки. Запросите новый код."
        var resetAttempts = 0
        StubProtocol.handle = { request in
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"))
            if request.url?.path == "/api/v1/auth/forgot-password" { return (200, "{}") }
            XCTAssertEqual(request.url?.path, "/api/v1/auth/reset-password")
            resetAttempts += 1
            return resetAttempts == 1 ? (400, "{\"code\":\"INVALID_TOKEN\",\"message\":\"\(explanation)\"}") : (200, "{}")
        }
        do {
            try await api.resetPassword(email: "a@example.com", code: "000000", password: "sample12345")
            XCTFail("Expired reset code must be rejected")
        } catch let error as APIError {
            XCTAssertEqual(error.code, "INVALID_TOKEN")
            XCTAssertEqual(error.localizedDescription, explanation)
        }
        try await api.forgotPassword(email: "a@example.com")
        try await api.resetPassword(email: "a@example.com", code: "123456", password: "sample12345")
        XCTAssertEqual(resetAttempts, 2)
        XCTAssertNil(vault.read(), "Resetting a password must not silently sign in")
    }

    func testAppleVoIPDeviceAndInvitationUseAuthenticatedSession() async throws {
        let api = try client(vault: MemoryVault("saved-token"))
        let id = UUID().uuidString.lowercased(), recipient = UUID().uuidString.lowercased()
        var methods: [String] = []
        StubProtocol.handle = { request in
            if request.url!.path.hasSuffix("/refresh") { return (200, "{\"session\":\(self.sessionJSON)}") }
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer access-new")
            methods.append(request.httpMethod!)
            if request.url!.path.hasSuffix("/apple-voip-device") {
                return request.httpMethod == "PUT" ? (200, #"{"ok":true,"enabled":false}"#) : (200, #"{"ok":true}"#)
            }
            XCTAssertEqual(request.url?.path, "/api/v1/call-invitations/\(id)")
            return (200, "{\"invitation\":{\"id\":\"\(id)\",\"callUUID\":\"\(id)\",\"recipientId\":\"\(recipient)\",\"status\":\"pending\",\"roomId\":\"ABCDEFGHJKLM\",\"inviter\":{\"displayName\":\"Макс\"},\"expiresAt\":\"2099-01-01T00:00:00Z\"}}")
        }
        let token = String(repeating: "ab", count: 32)
        let enabled = try await api.registerAppleVoIPDevice(token: token, environment: "sandbox")
        XCTAssertFalse(enabled, "A server without APNs configuration must not claim delivery is enabled")
        let invitation = try await api.appleCallInvitation(id: id)
        XCTAssertEqual(invitation.callUUID, UUID(uuidString: id))
        XCTAssertEqual(invitation.recipientId, recipient)
        try await api.unregisterAppleVoIPDevice(token: token)
        XCTAssertEqual(methods, ["PUT", "GET", "DELETE"])
    }

    func testInvalidVoIPRegistrationNeverUsesNetwork() async throws {
        let api = try client(vault: MemoryVault("saved-token"))
        StubProtocol.handle = { _ in XCTFail("No network expected"); return (500, "{}") }
        do { _ = try await api.registerAppleVoIPDevice(token: "not-a-token", environment: "sandbox"); XCTFail("Invalid token accepted") } catch {}
        do { _ = try await api.registerAppleVoIPDevice(token: String(repeating: "ab", count: 32), environment: "unknown"); XCTFail("Invalid environment accepted") } catch {}
    }

    func testRegistrationKeepsOptionalNameAndConsentVersion() throws {
        let input = Registration(email: " A@B.EXAMPLE ", username: " Alice ", displayName: " ",
                                 password: "test123456", birthDate: "2001-12-30", legalVersion: "v2",
                                 acceptedTerms: true, acceptedPrivacy: true)
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(input)) as? [String: Any])
        XCTAssertEqual(body["email"] as? String, "a@b.example")
        XCTAssertEqual(body["username"] as? String, "alice")
        XCTAssertNil(body["displayName"])
        XCTAssertEqual(body["legalVersion"] as? String, "v2")
        XCTAssertEqual(body["acceptedTerms"] as? Bool, true)
        XCTAssertEqual(body["acceptedPrivacy"] as? Bool, true)
        XCTAssertTrue(Registration.validPassword("пароль123456"))
        XCTAssertFalse(Registration.validPassword("1234567890"))
    }

    func testVerificationCanRetryAfterExpiredCode() async throws {
        let vault = MemoryVault()
        let api = try client(vault: vault)
        StubProtocol.handle = { _ in (400, #"{"code":"CODE_EXPIRED"}"#) }
        do { _ = try await api.verifyEmail(email: "a@example.com", code: "000000"); XCTFail("Expired code accepted") }
        catch { XCTAssertNil(vault.read()) }
        StubProtocol.handle = { request in
            XCTAssertEqual(request.url?.path, "/api/v1/auth/verify-email")
            return (200, "{\"user\":\(self.userJSON),\"session\":\(self.sessionJSON)}")
        }
        let user = try await api.verifyEmail(email: "a@example.com", code: "123456")
        XCTAssertEqual(user.id, "u1")
        XCTAssertEqual(vault.read(), "refresh-new")
    }

    func testRejectsInsecureOrCredentialBearingEndpoint() {
        for address in ["http://trlka.com/api", "https://user:password@trlka.com/api", "https://trlka.com/api?override=1"] {
            XCTAssertThrowsError(try AccountClient(baseURL: URL(string: address)!))
        }
    }

    func testLoginStoresRefreshTokenAndUsesAPIPath() async throws {
        let vault = MemoryVault()
        StubProtocol.handle = { request in
            XCTAssertEqual(request.url?.path, "/api/v1/auth/login")
            XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"))
            XCTAssertEqual(request.httpMethod, "POST")
            return (200, "{\"user\":\(self.userJSON),\"session\":\(self.sessionJSON)}")
        }
        let user = try await client(vault: vault).login(login: "@german", password: "test-only")
        XCTAssertEqual(user.username, "german")
        XCTAssertEqual(vault.read(), "refresh-new")
    }

    func testOfflineRestoreRetainsRefreshToken() async throws {
        let vault = MemoryVault("saved-token")
        StubProtocol.handle = { _ in throw URLError(.notConnectedToInternet) }
        do { _ = try await client(vault: vault).restore(); XCTFail("Expected offline error") }
        catch { XCTAssertEqual(vault.read(), "saved-token") }
    }

    func testExpiredSessionClearsVault() async throws {
        let vault = MemoryVault("expired-token")
        StubProtocol.handle = { _ in (401, #"{"code":"INVALID_SESSION"}"#) }
        let result = try await client(vault: vault).restore()
        XCTAssertNil(result)
        XCTAssertNil(vault.read())
    }

    @MainActor
    func testRevokedSessionDuringUseClearsTokensAndNotifiesOnlyOnce() async throws {
        let vault = MemoryVault("revoked-token")
        let api = try client(vault: vault)
        var notifications = 0
        await api.setSessionExpiredHandler { notifications += 1 }
        StubProtocol.handle = { request in
            XCTAssertEqual(request.url?.path, "/api/v1/auth/refresh")
            return (401, #"{"code":"INVALID_SESSION"}"#)
        }
        do { _ = try await api.chats(); XCTFail("Revoked session must fail") } catch {}
        XCTAssertNil(vault.read())
        XCTAssertEqual(notifications, 1)
        do { _ = try await api.chats(); XCTFail("Reauthentication is required") } catch {}
        XCTAssertEqual(notifications, 1, "The expired account should be dismissed only once")
    }

    @MainActor
    func testLateRevocationCannotClearNewLogin() async throws {
        let vault = MemoryVault("old-token")
        let api = try client(vault: vault)
        var notifications = 0
        await api.setSessionExpiredHandler { notifications += 1 }
        let refreshStarted = expectation(description: "Old account refresh started")
        StubProtocol.handle = { request in
            if request.url?.path == "/api/v1/auth/refresh" {
                refreshStarted.fulfill()
                Thread.sleep(forTimeInterval: 0.15)
                return (401, #"{"code":"INVALID_SESSION"}"#)
            }
            XCTAssertEqual(request.url?.path, "/api/v1/auth/login")
            return (200, "{\"user\":\(self.userJSON),\"session\":\(self.sessionJSON)}")
        }
        let oldRequest = Task { try await api.chats() }
        await fulfillment(of: [refreshStarted], timeout: 2)
        _ = try await api.login(login: "tester", password: "sample12345")
        do { _ = try await oldRequest.value; XCTFail("Old request must fail") } catch {}
        XCTAssertEqual(vault.read(), "refresh-new")
        XCTAssertEqual(notifications, 0)
    }

    @MainActor
    func testOfflineRefreshDoesNotSignOutActiveSession() async throws {
        let vault = MemoryVault("saved-token")
        let api = try client(vault: vault)
        var notifications = 0
        await api.setSessionExpiredHandler { notifications += 1 }
        StubProtocol.handle = { _ in throw URLError(.notConnectedToInternet) }
        do { _ = try await api.chats(); XCTFail("Offline request must fail") } catch {}
        XCTAssertEqual(vault.read(), "saved-token")
        XCTAssertEqual(notifications, 0)
    }

    func testServerOutageRetainsSessionAndShowsSafeError() async throws {
        let vault = MemoryVault("saved-token")
        StubProtocol.handle = { _ in (503, "private upstream error") }
        do { _ = try await client(vault: vault).restore(); XCTFail("Expected 503") }
        catch let error as APIError {
            XCTAssertEqual(error.status, 503)
            XCTAssertFalse(error.message.contains("private"))
            XCTAssertEqual(vault.read(), "saved-token")
        }
    }

    func testConcurrentRequestsShareRefreshAndUseNewAccessToken() async throws {
        let vault = MemoryVault("saved-token")
        let lock = NSLock()
        var refreshes = 0
        StubProtocol.handle = { request in
            if request.url!.path.hasSuffix("/refresh") {
                lock.lock(); refreshes += 1; lock.unlock()
                Thread.sleep(forTimeInterval: 0.1)
                return (200, "{\"session\":\(self.sessionJSON)}")
            }
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer access-new")
            return (200, #"{"chats":[]}"#)
        }
        let api = try client(vault: vault)
        async let first = api.chats()
        async let second = api.chats()
        _ = try await (first, second)
        XCTAssertEqual(refreshes, 1)
    }

    func testLogoutDoesNotRestoreTokensWhenServerIsOffline() async throws {
        let vault = MemoryVault("saved-token")
        StubProtocol.handle = { _ in throw URLError(.notConnectedToInternet) }
        try await client(vault: vault).logout()
        XCTAssertNil(vault.read())
    }

    func testAccountDeletionKeepsSessionOnRejectionAndClearsItOnSuccess() async throws {
        let vault = MemoryVault("saved-token")
        let api = try client(vault: vault)
        var reject = true
        StubProtocol.handle = { request in
            if request.url?.path == "/api/v1/auth/refresh" {
                return (200, "{\"session\":\(self.sessionJSON)}")
            }
            XCTAssertEqual(request.url?.path, "/api/v1/me")
            XCTAssertEqual(request.httpMethod, "DELETE")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer access-new")
            if reject { return (403, #"{"code":"INVALID_PASSWORD","message":"Неверный пароль"}"#) }
            return (204, "")
        }
        do {
            try await api.deleteAccount(password: "incorrect")
            XCTFail("Deletion must stay pending when the server rejects the password")
        } catch let error as APIError {
            XCTAssertEqual(error.code, "INVALID_PASSWORD")
            XCTAssertEqual(vault.read(), "refresh-new")
        }
        reject = false
        try await api.deleteAccount(password: "fixture-password")
        XCTAssertNil(vault.read())
        let restored = try await api.restore()
        XCTAssertNil(restored)
    }

    func testBlockRequiresAnIdentifierAndUsesAuthenticatedServerRoute() async throws {
        let vault = MemoryVault("saved-token")
        let api = try client(vault: vault)
        do {
            try await api.block(userID: "../invalid")
            XCTFail("Expected identifier validation before sending the request")
        } catch let error as APIError {
            XCTAssertEqual(error.code, "INVALID_ID")
        }
        let userID = "22222222-2222-4222-8222-222222222222"
        var mutations = 0
        StubProtocol.handle = { request in
            if request.url?.path == "/api/v1/auth/refresh" {
                return (200, "{\"session\":\(self.sessionJSON)}")
            }
            mutations += 1
            XCTAssertEqual(request.url?.path, "/api/v1/blocks/\(userID)")
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer access-new")
            return (204, "")
        }
        try await api.block(userID: userID)
        XCTAssertEqual(mutations, 1)
    }

    func testLogoutDuringRefreshCannotResurrectSession() async throws {
        let vault = MemoryVault("saved-token")
        let started = expectation(description: "Refresh started")
        StubProtocol.handle = { _ in
            started.fulfill()
            Thread.sleep(forTimeInterval: 0.15)
            return (200, "{\"session\":\(self.sessionJSON)}")
        }
        let api = try client(vault: vault)
        let pending = Task { try await api.chats() }
        await fulfillment(of: [started], timeout: 2)
        try await api.logout()
        do { _ = try await pending.value; XCTFail("Request must be cancelled") }
        catch {}
        XCTAssertNil(vault.read())
    }

    func testActiveEndpointPickedForAuthenticationAndSignaling() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubProtocol.self]
        let backup = URL(string: "https://backup.example/api")!
        let api = try AccountClient(baseURL: URL(string: "https://primary.example/api")!, reserve: backup,
                                    transport: URLSession(configuration: config), vault: MemoryVault())
        var writes = 0
        StubProtocol.handle = { request in
            if request.url?.path == "/api/health" {
                XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"))
                if request.url?.host == "primary.example" { return (503, "{}") }
                return (200, #"{"ok":true,"service":"freetalk-api"}"#)
            }
            XCTAssertEqual(request.url?.host, "backup.example")
            writes += 1
            return (503, "{}")
        }
        do { _ = try await api.login(login: "tester", password: "sample"); XCTFail("Expected service outage") } catch {}
        XCTAssertEqual(writes, 1, "A mutation must never be replayed after an ambiguous outcome")
        let route = try await api.readyEndpoint()
        XCTAssertEqual(route, backup)
        let signal = try await api.signalingURL(roomID: "ABCDEFGHJKLM")
        XCTAssertEqual(signal.host, backup.host)
    }

    func testAttachmentAndMessageActionsUseAuthenticatedEndpoints() async throws {
        let chat = UUID().uuidString, message = UUID().uuidString
        let api = try client(vault: MemoryVault("refresh"))
        var actions: [String] = []
        StubProtocol.handle = { request in
            if request.url!.path.hasSuffix("/refresh") { return (200, "{\"session\":\(self.sessionJSON)}") }
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer access-new")
            actions.append(request.httpMethod! + " " + request.url!.lastPathComponent)
            if request.url!.path.hasSuffix("/files") {
                XCTAssertTrue(request.value(forHTTPHeaderField: "Content-Type")?.hasPrefix("multipart/form-data; boundary=") == true)
                return (200, #"{"message":{"id":"m","kind":"file","body":"upload.txt","created_at":"2026-11-01T10:00:00Z","metadata":{"filename":"upload.txt","size":4}}}"#)
            }
            if request.url!.path.hasSuffix("/file") { return (200, "test") }
            return (200, "{}")
        }
        let sent = try await api.sendAttachment(chatID: chat, bytes: Data("test".utf8), filename: "upload.txt", image: false)
        XCTAssertEqual(sent.metadata?.filename, "upload.txt")
        let attachment = try await api.attachment(messageID: message, image: false)
        XCTAssertEqual(attachment, Data("test".utf8))
        try await api.react(messageID: message, emoji: "👍", remove: false)
        try await api.markRead(chatID: chat, messageIDs: [message])
        try await api.forward(messageID: message, to: chat)
        XCTAssertEqual(actions, ["POST files", "GET file", "PUT reactions", "POST reads", "POST forward"])
    }

    func testSavedNotebookUsesPersonalCollectionsContract() async throws {
        let id = UUID().uuidString.lowercased()
        StubProtocol.handle = { request in
            switch request.url?.lastPathComponent {
            case "refresh": return (200, "{\"session\":\(self.sessionJSON)}")
            case "saved":
                XCTAssertEqual(request.httpMethod, "POST")
                return (200, "{\"chat\":{\"id\":\"\(id)\"}}")
            default:
                XCTAssertEqual(request.value(forHTTPHeaderField: "X-Trlka-Chat-Collections"), "1")
                return (200, "{\"chats\":[{\"id\":\"\(id)\",\"type\":\"direct\",\"members\":[],\"isSaved\":true,\"archived\":false}]}")
            }
        }
        let result = try await client(vault: MemoryVault("refresh")).savedChat()
        XCTAssertEqual(result.id, id)
        XCTAssertEqual(result.isSaved, true)
        XCTAssertEqual(result.archived, false)
    }

    func testCaptchaRequirementIsNotBypassed() async throws {
        let vault = MemoryVault()
        StubProtocol.handle = { _ in (403, #"{"code":"CAPTCHA_REQUIRED","message":"Пройдите CAPTCHA"}"#) }
        do { _ = try await client(vault: vault).login(login: "test", password: "test"); XCTFail("Expected CAPTCHA") }
        catch let error as APIError { XCTAssertEqual(error.code, "CAPTCHA_REQUIRED") }
        XCTAssertNil(vault.read())
    }

    func testRejectsMessageWithoutMakingNetworkRequest() async throws {
        StubProtocol.handle = { _ in XCTFail("No network expected"); return (500, "") }
        let api = try client(vault: MemoryVault())
        do { _ = try await api.send(chatID: UUID().uuidString, text: "  "); XCTFail("Expected validation") }
        catch let error as APIError { XCTAssertEqual(error.code, "INVALID_MESSAGE") }
        do { _ = try await api.messages(chatID: "../../auth/logout"); XCTFail("Expected validation") }
        catch let error as APIError { XCTAssertEqual(error.code, "INVALID_ID") }
    }

    func testMessagePageMatchesExistingServerContract() throws {
        let json = #"{"messages":[{"id":"m1","kind":"text","body":"Привет","sender_id":"u1","display_name":"Тест","created_at":"2026-11-01T12:00:00.000Z","expires_at":null,"metadata":{}}],"hasMore":true,"retentionHours":null,"pinnedMessage":null}"#
        let page = try JSONDecoder().decode(MessagePage.self, from: Data(json.utf8))
        XCTAssertEqual(page.messages.first?.senderID, "u1")
        XCTAssertEqual(page.messages.first?.preview, "Привет")
        XCTAssertTrue(page.hasMore)
    }

    func testChatNavigationIdentitySurvivesListRefresh() throws {
        func decode(_ text: String) throws -> Chat {
            try JSONDecoder().decode(Chat.self, from: Data(text.utf8))
        }
        let first = try decode(#"{"id":"c1","type":"group","title":"Команда","lastMessage":"Первое","members":[]}"#)
        let updated = try decode(#"{"id":"c1","type":"group","title":"Новое название","lastMessage":"Следующее","members":[]}"#)
        XCTAssertEqual(first, updated)
        XCTAssertEqual(Set([first, updated]).count, 1)
    }
}
