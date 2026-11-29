import AppKit
import Foundation
import UserNotifications

private typealias CallCallback = @convention(c) (UnsafePointer<CChar>) -> Void

// All state and AppKit work are confined to the main queue. No token or room
// identifier crosses this bridge or enters a system notification payload.
private final class CallNotifications: NSObject, UNUserNotificationCenterDelegate {
    var callback: CallCallback?
    var audioData = Data()
    var userId: String?
    var scope: String?
    var soundEnabled = true
    var volume: Float = 1
    var authorization = "unknown"
    var activity: NSObjectProtocol?
    var sleeping = false
    var sessionInactive = false
    var displayAsleep = false
    var sound: NSSound?
    var activeId: String?
    var expiresAt: Double = 0
    var serial: UInt64 = 0
    var deadline: DispatchWorkItem?
    var observers: [NSObjectProtocol] = []
    var notificationIds: Set<String> = []
    let center = UNUserNotificationCenter.current()

    func emit(_ value: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: value),
              let json = String(data: data, encoding: .utf8) else { return }
        json.withCString { callback?($0) }
    }

    func initialize(_ callback: @escaping CallCallback, audio: Data) {
        self.callback = callback
        audioData = audio
        center.delegate = self
        center.getDeliveredNotifications { [weak self] delivered in
            let old = delivered.map { $0.request.identifier }.filter { $0.hasPrefix("trlka-incoming-") }
            self?.center.removeDeliveredNotifications(withIdentifiers: old)
        }
        let accept = UNNotificationAction(identifier: "accept", title: "Ответить", options: [.foreground])
        let decline = UNNotificationAction(identifier: "decline", title: "Отклонить", options: [])
        center.setNotificationCategories([UNNotificationCategory(
            identifier: "trlka-incoming-call", actions: [accept, decline], intentIdentifiers: [], options: [])])
        queryPermission(requestId: 0, request: false)
        guard observers.isEmpty else { return }
        let workspace = NSWorkspace.shared.notificationCenter
        observers.append(workspace.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main) { [weak self] _ in
            guard let self else { return }
            self.sleeping = true
            self.clear()
            self.updateActivity()
        })
        observers.append(workspace.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
            guard let self else { return }
            self.sleeping = false
            self.resume("wake")
        })
        observers.append(workspace.addObserver(forName: NSWorkspace.sessionDidBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            self?.sessionInactive = false
            self?.resume("unlock")
        })
        observers.append(workspace.addObserver(forName: NSWorkspace.sessionDidResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
            self?.sessionInactive = true
        })
        observers.append(workspace.addObserver(forName: NSWorkspace.screensDidSleepNotification, object: nil, queue: .main) { [weak self] _ in
            self?.displayAsleep = true
        })
        observers.append(workspace.addObserver(forName: NSWorkspace.screensDidWakeNotification, object: nil, queue: .main) { [weak self] _ in
            self?.displayAsleep = false
        })
        observers.append(NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            self?.emit(["kind": "resume", "reason": "activated"])
        })
    }

    func updateActivity() {
        if userId != nil && !sleeping && activity == nil {
            activity = ProcessInfo.processInfo.beginActivity(
                options: .userInitiatedAllowingIdleSystemSleep,
                reason: "Receive incoming Trlka calls for the signed-in account")
        } else if (userId == nil || sleeping), let activity {
            ProcessInfo.processInfo.endActivity(activity)
            self.activity = nil
        }
    }

    func resume(_ reason: String) {
        // A pre-sleep packet/notification may no longer describe a live call.
        // Clear it before asking Rust/JS to reconnect and reconcile status.
        if reason == "wake" || expiresAt <= Date().timeIntervalSince1970 * 1000 { clear() }
        updateActivity()
        emit(["kind": "resume", "reason": reason])
    }

    func notificationId(_ id: String) -> String { "trlka-incoming-" + id }

    func remove(_ id: String) {
        let ids = Array(notificationIds.filter { $0.hasPrefix(notificationId(id) + ".") })
        center.removePendingNotificationRequests(withIdentifiers: ids)
        center.removeDeliveredNotifications(withIdentifiers: ids)
        notificationIds.subtract(ids)
    }

    func clear() {
        serial &+= 1
        deadline?.cancel()
        deadline = nil
        sound?.stop()
        sound = nil
        if let activeId { remove(activeId) }
        activeId = nil
        expiresAt = 0
    }

    func incoming(_ value: [String: Any]) {
        guard let owner = value["userId"] as? String, owner == userId,
              let incomingScope = value["scope"] as? String, incomingScope == scope,
              let id = value["invitationId"] as? String, UUID(uuidString: id) != nil,
              let end = value["expiresAtMs"] as? Double,
              let name = value["displayName"] as? String, !name.isEmpty,
              !sleeping else { return }
        let now = Date().timeIntervalSince1970 * 1000
        guard end.isFinite, end > now, end <= now + 45_000 else { return }
        if activeId == id { return }
        clear()
        activeId = id
        expiresAt = end
        let currentSerial = serial
        if soundEnabled, volume > 0 {
            let ringtone = NSSound(data: audioData)
            ringtone?.loops = true
            ringtone?.volume = volume
            sound = ringtone
            _ = ringtone?.play()
        }
        let expiry = DispatchWorkItem { [weak self] in
            guard let self, self.serial == currentSerial, self.activeId == id else { return }
            self.clear()
            self.emit(["kind": "expired", "invitationId": id])
        }
        deadline = expiry
        // CoreAudio can take noticeable time to initialize on the first ring.
        // Preserve the server's absolute deadline instead of adding that setup
        // latency to the caller's invitation lifetime.
        let remaining = max(0, end - Date().timeIntervalSince1970 * 1000) / 1000
        DispatchQueue.main.asyncAfter(deadline: .now() + remaining, execute: expiry)

        // Being the active app does not mean its window is visible (it can be
        // minimized). Submit the notification and decide foreground suppression
        // in willPresent using the actual key window as well as session state.
        center.getNotificationSettings { [weak self] settings in
            DispatchQueue.main.async {
                guard let self, self.serial == currentSerial, self.activeId == id,
                      self.userId == owner, self.scope == incomingScope,
                      self.expiresAt > Date().timeIntervalSince1970 * 1000,
                      settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional else { return }
                let content = UNMutableNotificationContent()
                content.title = "Trlka"
                content.body = String(name.prefix(48)) + " · Входящий звонок"
                content.categoryIdentifier = "trlka-incoming-call"
                content.userInfo = ["invitationId": id]
                // NSSound owns ringing, so a notification cannot double the sound.
                content.sound = nil
                let identifier = self.notificationId(id) + "." + String(currentSerial)
                self.notificationIds.insert(identifier)
                let request = UNNotificationRequest(identifier: identifier, content: content, trigger: nil)
                self.center.add(request) { [weak self] _ in
                    DispatchQueue.main.async {
                        guard let self else { return }
                        if self.serial != currentSerial || self.activeId != id || self.userId != owner {
                            self.center.removePendingNotificationRequests(withIdentifiers: [identifier])
                            self.center.removeDeliveredNotifications(withIdentifiers: [identifier])
                            self.notificationIds.remove(identifier)
                        }
                    }
                }
            }
        }
    }

    func queryPermission(requestId: UInt64, request: Bool) {
        let complete: () -> Void = { [weak self] in
            self?.center.getNotificationSettings { [weak self] settings in
                DispatchQueue.main.async {
                    guard let self else { return }
                    switch settings.authorizationStatus {
                    case .notDetermined: self.authorization = "not-determined"
                    case .denied: self.authorization = "denied"
                    case .authorized: self.authorization = "authorized"
                    case .provisional: self.authorization = "provisional"
                    @unknown default: self.authorization = "unknown"
                    }
                    self.emit(["kind": "permission", "requestId": requestId, "authorization": self.authorization])
                }
            }
        }
        if request && userId != nil && NSApp.isActive {
            center.requestAuthorization(options: [.alert, .sound]) { _, _ in complete() }
        } else { complete() }
    }

    func command(_ value: [String: Any]) {
        switch value["kind"] as? String {
        case "configure":
            let owner = value["userId"] as? String
            if owner != userId { clear(); scope = nil }
            userId = owner
            soundEnabled = value["soundEnabled"] as? Bool ?? true
            let configured = value["volume"] as? Double ?? 1
            volume = configured.isFinite ? Float(min(1, max(0, configured))) : 0
            sound?.volume = volume
            if !soundEnabled { sound?.stop(); sound = nil }
            updateActivity()
        case "transport":
            guard value["userId"] as? String == userId, userId != nil,
                  let nextScope = value["scope"] as? String else { return }
            if value["connected"] as? Bool == true {
                if nextScope != scope { clear() }
                scope = nextScope
            } else if nextScope == scope { clear(); scope = nil }
        case "incoming": incoming(value)
        case "resolve":
            if let id = value["invitationId"] as? String {
                if id == activeId { clear() } else { remove(id) }
            }
        case "permission": queryPermission(requestId: value["requestId"] as? UInt64 ?? 0, request: value["request"] as? Bool ?? false)
        case "shutdown":
            clear()
            userId = nil
            scope = nil
            updateActivity()
        #if TRLKA_BACKGROUND_TEST
        case "probe":
            emit(["kind": "probe", "requestId": value["requestId"] ?? 0,
                  "activeId": activeId as Any? ?? NSNull(), "activeCount": activeId == nil ? 0 : 1,
                  "playing": sound?.isPlaying ?? false, "currentTime": sound?.currentTime ?? 0,
                  "expiresAtMs": expiresAt, "nowMs": Date().timeIntervalSince1970 * 1000,
                  "activity": activity != nil, "authorization": authorization,
                  "trackedNotificationIds": Array(notificationIds)])
        case "probe-notifications":
            let requestId = value["requestId"] ?? 0
            center.getPendingNotificationRequests { [weak self] requests in
                self?.center.getDeliveredNotifications { [weak self] delivered in
                    DispatchQueue.main.async {
                        self?.emit(["kind": "probe-notifications", "requestId": requestId,
                                    "pendingIds": requests.map { $0.identifier },
                                    "deliveredIds": delivered.map { $0.request.identifier }])
                    }
                }
            }
        #endif
        default: break
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter,
                                willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        DispatchQueue.main.async { [weak self] in
            let key = NSApp.keyWindow
            let visibleForeground = NSApp.isActive && key?.isVisible == true && key?.isMiniaturized == false
                && self?.sessionInactive != true && self?.displayAsleep != true
            completionHandler(visibleForeground ? [] : [.banner, .list])
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter,
                                didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        DispatchQueue.main.async { [weak self] in
            defer { completionHandler() }
            guard let self,
                  let id = response.notification.request.content.userInfo["invitationId"] as? String,
                  self.activeId == id, self.userId != nil,
                  self.expiresAt > Date().timeIntervalSince1970 * 1000 else { return }
            let action: String
            switch response.actionIdentifier {
            case "accept": action = "accept"
            case "decline": action = "decline"
            case UNNotificationDefaultActionIdentifier: action = "open"
            default: return
            }
            self.clear()
            self.emit(["kind": "action", "invitationId": id, "action": action])
        }
    }
}

private let callNotifications = CallNotifications()

@_cdecl("trlka_calls_initialize")
public func trlkaCallsInitialize(_ callback: @escaping @convention(c) (UnsafePointer<CChar>) -> Void,
                                 _ audioBytes: UnsafePointer<UInt8>, _ audioCount: Int) {
    let audio = Data(bytes: audioBytes, count: max(0, min(audioCount, 2 * 1024 * 1024)))
    DispatchQueue.main.async { callNotifications.initialize(callback, audio: audio) }
}

@_cdecl("trlka_calls_command")
public func trlkaCallsCommand(_ json: UnsafePointer<CChar>) {
    guard let data = String(cString: json).data(using: .utf8),
          let value = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return }
    DispatchQueue.main.async { callNotifications.command(value) }
}
