import SwiftUI
import TRLKACore

enum CallMediaFocus: Equatable {
    case participant(String)
    case screen(String)

    var participantID: String {
        switch self {
        case .participant(let id), .screen(let id): return id
        }
    }

    var screenParticipantID: String? {
        if case .screen(let id) = self { return id }
        return nil
    }
}

struct AudioParticipantRow: View {
    let participant: RoomParticipant
    let account: AccountStore
    var body: some View {
        HStack(spacing: 12) {
            ProfileAvatar(name: participant.name, url: participant.avatar, client: account.client, size: 46)
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Text(participant.name).font(.system(size: 15, weight: .semibold)).lineLimit(1)
                    if participant.id == account.calls.selfID { Text("вы").font(.system(size: 9, weight: .bold)).foregroundStyle(Brand.muted) }
                    if participant.isOwner { Image(systemName: "crown.fill").font(.system(size: 11)).foregroundStyle(.yellow) }
                }
                Text(account.calls.connectionState(participant.id)).font(.system(size: 12)).foregroundStyle(Brand.muted).lineLimit(1)
            }
            Spacer(minLength: 4)
            if participant.deafened == true { Image(systemName: "speaker.slash.fill").foregroundStyle(Color.pink).accessibilityLabel("Звук звонка выключен") }
            else if participant.muted { Image(systemName: "mic.slash.fill").foregroundStyle(Color.pink).accessibilityLabel("Микрофон выключен") }
            else {
                HStack(spacing: 3) {
                    ForEach(0..<4) { index in
                        RoundedRectangle(cornerRadius: 2).fill(Brand.accent)
                            .frame(width: 3, height: 3 + min(1, account.calls.level(participant.id) * 6) * [12.0, 20.0, 16.0, 9.0][index])
                    }
                }.frame(width: 24, height: 24)
            }
        }.padding(.horizontal, 16).padding(.vertical, 12)
            .overlay(alignment: .bottom) { Rectangle().fill(Brand.muted.opacity(0.12)).frame(height: 0.5).padding(.leading, 74) }
            .accessibilityIdentifier("call.participant.\(participant.id)")
    }
}

struct VideoCallCanvas: View {
    let account: AccountStore
    let mirrorSelf: Bool
    var hasVideo = true
    @Binding var focus: CallMediaFocus?
    @State private var secondaryID: String?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private var transition: Animation? { reduceMotion ? nil : .spring(response: 0.34, dampingFraction: 0.88) }

    var body: some View {
        GeometryReader { geometry in
            let call = account.calls
            // The lazy ForEach closures must index the same roster snapshot as
            // the layout, even if a waiting guest joins mid-transition.
            let participants = call.participants
            let waiting = call.waiting
            let focused = participants.first { $0.id == focus?.participantID }
            let presentation = focus?.screenParticipantID != nil
            let width = max(1, geometry.size.width)
            let height = max(1, geometry.size.height)
            let bounds = CGSize(width: width, height: height)
            let layout = CallTileLayout(width: width, height: height, count: participants.count + waiting.count, hasVideo: hasVideo)
            ScrollViewReader { scroll in
                ZStack(alignment: .topLeading) {
                    ScrollView {
                        ZStack(alignment: .topLeading) {
                            ForEach(Array(participants.enumerated()), id: \.element.id) { index, participant in
                                let frame = layout.frames[index]
                                let expanded = participant.id == focused?.id
                                let hidden = focused != nil && !expanded
                                let size = expanded ? bounds : CGSize(width: frame.width, height: frame.height)
                                ParticipantCard(participant: participant, account: account, mirrorSelf: mirrorSelf,
                                                side: min(size.width, size.height), tileSize: size, expanded: expanded,
                                                presentation: expanded && presentation)
                                    .contentShape(RoundedRectangle(cornerRadius: 20))
                                    .onTapGesture { focusParticipant(participant, replacing: focused == nil) }
                                    .accessibilityAction { focusParticipant(participant, replacing: focused == nil) }
                                    .accessibilityAddTraits(.isButton)
                                    .opacity(hidden ? 0 : 1)
                                    .accessibilityHidden(hidden)
                                    .allowsHitTesting(!hidden && !expanded)
                                    .position(x: expanded ? width / 2 : frame.x + frame.width / 2,
                                              y: expanded ? height / 2 : frame.y + frame.height / 2)
                                    .zIndex(expanded ? 1 : 0)
                            }
                            ForEach(Array(waiting.enumerated()), id: \.element.id) { index, person in
                                let frame = layout.frames[participants.count + index]
                                WaitingPersonCard(person: person, account: account, side: min(frame.width, frame.height), tileSize: CGSize(width: frame.width, height: frame.height))
                                    .opacity(focused == nil ? 1 : 0)
                                    .accessibilityHidden(focused != nil)
                                    .allowsHitTesting(focused == nil)
                                    .position(x: frame.x + frame.width / 2, y: frame.y + frame.height / 2)
                            }
                        }
                        .frame(width: width, height: focused == nil ? layout.canvasHeight : height)
                        .id("participants")
                    }
                    .scrollDisabled(focused != nil || !layout.needsScroll)
                    .scrollIndicators(.hidden)
                    .accessibilityIdentifier("call.video-grid")
                    if let focused, !presentation {
                        Button {
                            withAnimation(transition) { focus = nil; secondaryID = nil }
                        } label: {
                            Image(systemName: "arrow.down.right.and.arrow.up.left").font(.system(size: 18, weight: .semibold))
                                .frame(width: 44, height: 44).background(Brand.background.opacity(0.85), in: RoundedRectangle(cornerRadius: 13))
                        }
                        .padding(10)
                        .buttonStyle(CompactControlStyle())
                        .accessibilityLabel("Вернуться к участникам")
                        .accessibilityIdentifier("call.return-grid")
                        if let mini = miniParticipant(focused: focused), call.video(participantID: mini.id) != nil || call.video(participantID: mini.id, source: "screen") != nil || call.cameraOn {
                            FloatingCallPreview(participant: mini, account: account, mirrorSelf: mirrorSelf, bounds: bounds) {
                                withAnimation(transition) { secondaryID = focused.id; focus = mediaFocus(for: mini) }
                            }.transition(.opacity)
                        }
                    }
                }
                .frame(width: width, height: height)
                .clipped()
                .onChange(of: focus) { _, value in
                    if value != nil { scroll.scrollTo("participants", anchor: .top) }
                    else { secondaryID = nil }
                }
            }
            .animation(transition, value: call.participants.map(\.id))
            .animation(transition, value: call.waiting.map(\.id))
            .onChange(of: call.participants.map(\.id)) { _, ids in
                if let focus, !ids.contains(focus.participantID) { withAnimation(transition) { self.focus = nil } }
            }
        }
    }
    private func focusParticipant(_ participant: RoomParticipant, replacing: Bool) {
        guard replacing else { return }
        let call = account.calls
        withAnimation(transition) {
            focus = mediaFocus(for: participant)
            secondaryID = participant.id == call.selfID ? call.participants.first(where: { $0.id != call.selfID })?.id : call.selfID
        }
    }
    private func mediaFocus(for participant: RoomParticipant) -> CallMediaFocus {
        #if os(iOS)
        if account.calls.video(participantID: participant.id, source: "screen") != nil { return .screen(participant.id) }
        #endif
        return .participant(participant.id)
    }
    private func miniParticipant(focused: RoomParticipant) -> RoomParticipant? {
        let id = focused.id == account.calls.selfID ? secondaryID : account.calls.selfID
        return account.calls.participants.first { $0.id == id && $0.id != focused.id }
    }
}

struct FloatingCallPreview: View {
    let participant: RoomParticipant
    let account: AccountStore
    let mirrorSelf: Bool
    let bounds: CGSize
    var cameraOnly = false
    var portrait = false
    let onSwap: () -> Void
    @State private var placement = CallPreviewPlacement()
    @State private var scale: CGFloat = 1
    @GestureState private var drag = CGSize.zero
    @GestureState private var pinch: CGFloat = 1

    var body: some View {
        let ratio = portrait ? 1.33 : 0.75
        let maximum = max(1, min(240, bounds.width - 24, (bounds.height - 24) / ratio))
        let base = max(1, min(maximum, bounds.width > 650 ? 164 : portrait ? 112 : 140, bounds.width * 0.38))
        let width = min(maximum, max(min(96, maximum), base * scale * pinch))
        let height = width * ratio
        let availableWidth = max(0, bounds.width - width - 16)
        let availableHeight = max(0, bounds.height - height - 16)
        let displayed = placement.moving(x: drag.width, y: drag.height, availableWidth: availableWidth, availableHeight: availableHeight)
        let center = CGPoint(x: width / 2 + 8 + availableWidth * displayed.horizontal,
                             y: height / 2 + 8 + availableHeight * displayed.vertical)
        ParticipantCard(participant: participant, account: account, mirrorSelf: mirrorSelf, side: height, tileSize: CGSize(width: width, height: height), compact: true, cameraOnly: cameraOnly)
            .overlay(RoundedRectangle(cornerRadius: 20).stroke(Brand.accent.opacity(0.65), lineWidth: 1))
            .shadow(color: .black.opacity(0.4), radius: 10, y: 4)
            .gesture(DragGesture(minimumDistance: 6, coordinateSpace: .global)
                .updating($drag) { value, state, _ in state = value.translation }
                .onEnded { value in
                    placement = placement.moving(x: value.translation.width, y: value.translation.height,
                                                 availableWidth: availableWidth, availableHeight: availableHeight)
                })
            .simultaneousGesture(MagnificationGesture()
                .updating($pinch) { value, state, _ in state = value }
                .onEnded { value in scale = min(maximum / base, max(min(96, maximum) / base, scale * value)) })
            .onTapGesture(perform: onSwap)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Мини-превью. Нажмите, чтобы поменять местами")
            .accessibilityIdentifier("call.self-preview")
            .accessibilityValue(participant.id)
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { onSwap() }
            .position(center)
    }
}
