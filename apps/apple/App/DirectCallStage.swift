import SwiftUI
import TRLKACore

struct DirectCallPortrait: View {
    let account: AccountStore
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let call = account.calls
        let peer = call.participants.first { $0.id != call.selfID }
        let member = call.attachedChat?.members.first { $0.id != account.user?.id }
        let name = peer?.name ?? member?.displayName ?? call.title
        let avatar = peer?.avatar ?? member?.avatarUrl
        let speaking = peer.map { !($0.muted || $0.deafened == true) && call.level($0.id) > 0.035 } ?? false
        GeometryReader { geometry in
            let horizontal = geometry.size.width > geometry.size.height * 1.5 && geometry.size.height < 280
            let side = horizontal ? min(132, max(60, geometry.size.height - 24)) : min(176, max(80, geometry.size.height * 0.4))
            let layout = horizontal ? AnyLayout(HStackLayout(spacing: 24)) : AnyLayout(VStackLayout(spacing: 18))
            layout {
                ProfileAvatar(name: name, url: avatar, client: account.client, size: side)
                    .overlay(Circle().stroke(Brand.accent.opacity(speaking ? 0.75 : 0.18), lineWidth: speaking ? 3 : 1).padding(-7))
                    .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: speaking)
                VStack(spacing: 7) {
                    Text(name).font(.system(size: 25, weight: .semibold)).lineLimit(2).multilineTextAlignment(.center)
                    Text(peer.map { call.connectionState($0.id) } ?? "Ожидаем ответа…")
                        .font(.subheadline).foregroundStyle(Brand.muted)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("call.voice-portrait")
    }
}

struct DirectCallVideo: View {
    let account: AccountStore
    let primaryID: String
    let secondaryID: String?
    let mirrorSelf: Bool
    let onSwap: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ZStack {
            GeometryReader { geometry in
                if let primary = account.calls.participants.first(where: { $0.id == primaryID }) {
                    ParticipantCard(participant: primary, account: account, mirrorSelf: mirrorSelf,
                                    side: min(geometry.size.width, geometry.size.height), tileSize: geometry.size,
                                    expanded: true, cameraOnly: true, edgeToEdge: true)
                        .id(primary.id)
                        .transition(.opacity)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }.ignoresSafeArea()
            GeometryReader { geometry in
                if let secondary = account.calls.participants.first(where: { $0.id == secondaryID }) {
                    FloatingCallPreview(participant: secondary, account: account, mirrorSelf: mirrorSelf,
                                        bounds: geometry.size, cameraOnly: true, portrait: true, onSwap: onSwap)
                }
            }
            .padding(.horizontal, 8).padding(.top, 84)
            #if os(iOS)
            .padding(.bottom, account.calls.sharingScreen ? 158 : 106)
            #else
            .padding(.bottom, 106)
            #endif
        }
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.22), value: primaryID)
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.22), value: secondaryID)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("call.direct-video")
    }
}
