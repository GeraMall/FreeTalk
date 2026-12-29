import SwiftUI
import WebRTC
import TRLKACore

struct CallScreen: View {
    let account: AccountStore
    @State private var more = false
    @State private var invite = false
    @State private var showChat = false
    @State private var preferredCamera: String?
    @State private var focus: CallMediaFocus?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    #endif
    @AppStorage("trlka.mirrorSelfCamera") private var mirrorSelf = true
    var body: some View {
        let call = account.calls
        let cameras = Set(call.participants.filter { call.video(participantID: $0.id) != nil }.map(\.id))
        let screens = Set(call.participants.filter { call.video(participantID: $0.id, source: "screen") != nil }.map(\.id))
        let hasVideo = !cameras.isEmpty || !screens.isEmpty
        #if os(iOS)
        let wideLayout = horizontalSizeClass == .regular
        #else
        let wideLayout = false
        #endif
        let presentationID = focus?.screenParticipantID
        let presenter = call.participants.first { $0.id == presentationID }
        let sharedTrackID = presentationID.flatMap { call.video(participantID: $0, source: "screen")?.trackId }
        let presentation = presentationID != nil
        let stage = CallPresentation(direct: call.attachedChat?.type == "direct", compact: !wideLayout,
                                     participants: call.participants.map(\.id), selfID: call.selfID,
                                     waitingCount: call.waiting.count, cameras: cameras, screens: screens,
                                     preferredCamera: preferredCamera)
        let directVideo: Bool = { if case .directVideo = stage { return true }; return false }()
        let fullscreen = presentation || directVideo
        let showTileGrid = presentation || stage == .tiles
        ZStack {
            (fullscreen ? Color.black : Brand.background).ignoresSafeArea()
            if case .directVideo(let primary, let secondary) = stage {
                DirectCallVideo(account: account, primaryID: primary, secondaryID: secondary, mirrorSelf: mirrorSelf) {
                    preferredCamera = secondary
                }
                .transition(.opacity)
            } else {
            VStack(spacing: 16) {
                if focus == nil || !showTileGrid { callHeader(call) }
                ZStack {
                    if showTileGrid {
                        VideoCallCanvas(account: account, mirrorSelf: mirrorSelf, hasVideo: hasVideo, focus: $focus)
                            .transition(.opacity)
                    } else if stage == .voicePortrait {
                        DirectCallPortrait(account: account).transition(.opacity)
                    } else {
                        audioList(call).transition(.opacity)
                    }
                }
                if !presentation { callControls(call) }
            }
            .padding(.horizontal, presentation ? 0 : 16)
            .padding(.top, presentation ? 0 : 8)
            .frame(maxWidth: presentation ? .infinity : 900)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .ignoresSafeArea(presentation ? .container : [])
            }
            if directVideo {
                VStack {
                    callHeader(call, compact: true)
                        .padding(10).background(.black.opacity(0.5), in: RoundedRectangle(cornerRadius: 18))
                    Spacer(minLength: 0)
                    callControls(call, onVideo: true).padding(8)
                        .background(LinearGradient(colors: [.clear, .black.opacity(0.48)], startPoint: .top, endPoint: .bottom), in: RoundedRectangle(cornerRadius: 20))
                }.padding(.horizontal, 12).padding(.vertical, 6).foregroundStyle(.white).tint(.white)
                    .environment(\.colorScheme, .dark)
            }
            #if os(iOS)
            if presentation { presentationControls(call, presenter: presenter) }
            #endif
        }
        #if os(iOS)
        .statusBarHidden(fullscreen)
        #endif
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.24), value: showTileGrid)
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.24), value: stage)
        .animation(reduceMotion ? nil : .spring(response: 0.34, dampingFraction: 0.88), value: focus)
        .onChange(of: showTileGrid) { _, show in
            if !show { focus = nil }
        }
        .onChange(of: sharedTrackID) { _, track in
            if track == nil && focus?.screenParticipantID != nil { focus = nil }
        }
        .onChange(of: cameras) { _, active in
            if let preferredCamera, !active.contains(preferredCamera) { self.preferredCamera = nil }
            if let focus, focus.screenParticipantID == nil, !active.contains(focus.participantID) { self.focus = nil }
        }
        .onChange(of: hasVideo) { _, active in
            if !active { focus = nil; preferredCamera = nil }
        }
        .onChange(of: call.participants.count) { _, count in
            if count > 2 { preferredCamera = nil }
        }
        .sheet(isPresented: $more) { callOptions(call) }
        .sheet(isPresented: $showChat) {
            CallChatSheet(account: account)
        }
        .sheet(isPresented: $invite) { InviteToCallScreen(account: account) }
        #if os(iOS)
        .fullScreenCover(isPresented: Binding(get: { call.tabletPresented }, set: { if !$0 { call.closeTablet() } })) {
            CallTabletScreen(call: call, client: account.client)
        }
        #endif
        .alert("Звонок", isPresented: Binding(get: { call.error != nil }, set: { if !$0 { call.error = nil } })) {
            Button("Понятно") { call.error = nil }
        } message: { Text(call.error ?? "") }
    }

    #if os(iOS)
    private func presentationControls(_ call: CallController, presenter: RoomParticipant?) -> some View {
        VStack {
            HStack(spacing: 10) {
                Button { focus = nil } label: {
                    Image(systemName: "arrow.down.right.and.arrow.up.left").frame(width: 44, height: 44)
                }
                .buttonStyle(CompactControlStyle())
                .accessibilityLabel("Закрыть полноэкранный просмотр")
                .accessibilityIdentifier("call.close-presentation")
                VStack(alignment: .leading, spacing: 3) {
                    Text("Демонстрация экрана").font(.subheadline.weight(.semibold))
                        .accessibilityIdentifier("call.presentation")
                    if let presenter { Text(presenter.name).font(.caption).foregroundStyle(.white.opacity(0.75)).lineLimit(1) }
                }
                Spacer(minLength: 4)
                chatButton(call, onVideo: true)
            }
            .padding(.trailing, 6)
            .background(.black.opacity(0.72), in: RoundedRectangle(cornerRadius: 14))
            Spacer(minLength: 0)
            callControls(call, onVideo: true)
                .padding(6)
                .background(.black.opacity(0.72), in: RoundedRectangle(cornerRadius: 16))
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 4)
        .foregroundStyle(.white).tint(.white).environment(\.colorScheme, .dark)
        .accessibilityAction(.escape) { focus = nil }
    }
    #endif

    private func callOptions(_ call: CallController) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                Text("Настройки звонка").font(.title2.bold())
                #if os(iOS)
                if call.cameraOn {
                    Button { Task { await call.switchCamera() } } label: {
                        Label("Сменить камеру", systemImage: "camera.rotate")
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    }.disabled(call.cameraBusy).accessibilityIdentifier("call.switch-camera")
                }
                Button {
                    more = false
                    call.toggleScreen()
                } label: {
                    Label(call.sharingScreen ? "Остановить показ TRLKA" : "Показать экран TRLKA", systemImage: "rectangle.on.rectangle")
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                }
                .disabled(call.screenBusy || call.selfID.isEmpty)
                .accessibilityIdentifier("call.screen-share")
                Toggle("Отключить звук звонка", isOn: Binding(get: { call.deafened }, set: { call.setDeafened($0) }))
                Button { account.calls.toggleSpeaker() } label: {
                    Label(account.calls.speaker ? "Динамик включён" : "Разговорный динамик", systemImage: account.calls.speaker ? "speaker.wave.2.fill" : "ear")
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                }
                #endif
                #if DEBUG
                if PreviewFixtures.mode == "call-screen" {
                    Button("Остановить тестовый показ") { call.stopPreviewScreen(); more = false }
                        .accessibilityIdentifier("call.stop-preview-screen")
                }
                if PreviewFixtures.mode?.hasPrefix("call-direct") == true {
                    Button("Переключить тестовую камеру собеседника") {
                        call.togglePreviewRemoteCamera(PreviewFixtures.friendID); more = false
                    }.accessibilityIdentifier("call.toggle-preview-camera")
                    Button("Пригласить или убрать тестового участника") {
                        if call.participants.contains(where: { $0.id == PreviewFixtures.guestID }) {
                            call.participants.removeAll { $0.id == PreviewFixtures.guestID }
                        } else { call.participants.append(PreviewFixtures.guest) }
                        more = false
                    }.accessibilityIdentifier("call.toggle-preview-guest")
                }
                #endif
                Toggle("Зеркалить свою камеру", isOn: $mirrorSelf)
                Text("Другие участники видят камеру без зеркального отражения.").font(.caption).foregroundStyle(Brand.muted)
                if let code = try? RoomCode.parse(call.roomID), let link = URL(string: "https://trlka.com/join/\(code)") {
                    ShareLink(item: link) { Label("Поделиться комнатой", systemImage: "square.and.arrow.up").frame(maxWidth: .infinity, minHeight: 44, alignment: .leading) }
                    Text("Код комнаты: \(code)").font(.callout.monospaced()).textSelection(.enabled)
                }
                Button("Готово") { more = false }
            }.frame(maxWidth: .infinity, alignment: .leading).padding(24)
        }.accessibilityIdentifier("call.options").presentationDetents([.large])
    }

    private func callHeader(_ call: CallController, compact: Bool = false) -> some View {
        VStack(spacing: 16) {
            HStack(spacing: compact ? 8 : 14) {
                Button { call.presented = false } label: {
                    Image(systemName: "chevron.left").font(.system(size: 20, weight: .medium)).frame(width: 44, height: 44)
                }
                .buttonStyle(HeaderActionStyle(onVideo: compact)).accessibilityLabel("Свернуть звонок").accessibilityIdentifier("call.minimize")
                VStack(alignment: .leading, spacing: 5) {
                    Text(call.attachedChat?.type == "direct" && call.participants.count > 2 ? "Групповой звонок" : call.title)
                        .font(.headline).lineLimit(1).minimumScaleFactor(0.8)
                        .accessibilityIdentifier("call.title")
                    HStack(spacing: 5) {
                        Circle().fill(call.qualityColor).frame(width: 6, height: 6)
                        ViewThatFits(in: .horizontal) {
                            Text(call.qualityText).fixedSize()
                            Text(call.shortQualityText).lineLimit(1).minimumScaleFactor(0.75)
                        }
                        .font(.caption).foregroundStyle(compact ? .white.opacity(0.75) : Brand.muted)
                        .accessibilityLabel(call.qualityText)
                    }
                }
                Spacer(minLength: 4)
                Text(call.startedAt, style: .timer).font(.caption.monospacedDigit()).lineLimit(1)
                    .foregroundStyle(compact ? .white.opacity(0.75) : Brand.muted)
                if compact { chatButton(call, onVideo: true) }
                if compact {
                    Button { invite = true } label: { Image(systemName: "person.badge.plus") }
                        .buttonStyle(HeaderActionStyle(onVideo: true))
                        .accessibilityLabel("Пригласить в звонок").disabled(call.participants.count >= 8 || call.roomID.isEmpty)
                }
            }
            if !compact {
            HStack {
                ViewThatFits(in: .horizontal) {
                    Text("Участники · \(call.participants.count) из 8").fixedSize()
                    Text("\(call.participants.count) из 8").lineLimit(1)
                }
                .font(.subheadline.weight(.semibold))
                .accessibilityLabel("Участники · \(call.participants.count) из 8")
                Spacer()
                chatButton(call)
                Button { invite = true } label: {
                    ViewThatFits(in: .horizontal) {
                        Label("Добавить", systemImage: "person.badge.plus").font(.caption.weight(.semibold)).fixedSize()
                        Image(systemName: "person.badge.plus")
                    }.frame(minWidth: 44, minHeight: 32)
                }
                .buttonStyle(.bordered).accessibilityLabel("Пригласить в звонок")
                .disabled(call.participants.count >= 8 || call.roomID.isEmpty)
            }
            }
        }
    }

    private func chatButton(_ call: CallController, onVideo: Bool = false) -> some View {
        Button { showChat = true } label: {
            ViewThatFits(in: .horizontal) {
                Label("Чат", systemImage: "bubble.left")
                    .font(.system(size: 13, weight: .semibold)).fixedSize().padding(.horizontal, 12)
                Image(systemName: "bubble.left")
            }
                .frame(minWidth: 44, minHeight: 44)
                .background(onVideo ? Color.white.opacity(0.12) : Brand.incoming, in: Capsule())
                .contentShape(Capsule())
        }
        .buttonStyle(CompactControlStyle()).accessibilityLabel("Открыть чат звонка")
        .accessibilityIdentifier("call.chat").disabled(call.roomID.isEmpty)
    }

    private func audioList(_ call: CallController) -> some View {
        ScrollView {
            LazyVStack(spacing: 0) {
                ForEach(call.participants) { participant in
                    AudioParticipantRow(participant: participant, account: account)
                }
                ForEach(call.waiting) { person in
                    HStack(spacing: 12) {
                        ProfileAvatar(name: person.name, url: person.avatar, client: account.client, size: 42)
                        VStack(alignment: .leading, spacing: 5) { Text(person.name).font(.subheadline.weight(.semibold)).lineLimit(1); Text("Ожидаем подключения").font(.caption).foregroundStyle(Brand.muted) }
                        Spacer(minLength: 4)
                        Image(systemName: "phone.arrow.up.right").foregroundStyle(Brand.accent)
                    }.padding(14).trlkaPanel(18)
                }
                if call.participants.isEmpty && call.waiting.isEmpty { ProgressView("Подключаемся…").padding(32) }
            }.padding(.vertical, 2)
        }.scrollIndicators(.hidden).trlkaPanel(22).accessibilityIdentifier("call.audio-list")
    }

    private func callControls(_ call: CallController, onVideo: Bool = false) -> some View {
        let accent = onVideo ? Color(red: 0.65, green: 0.73, blue: 0.95) : Brand.accent
        let neutral: Color = onVideo ? .white : .primary
        return VStack(spacing: 16) {
            #if os(iOS)
            if call.sharingScreen {
                Button { call.toggleScreen() } label: {
                    Label("Остановить показ TRLKA", systemImage: "stop.circle.fill")
                }.buttonStyle(.bordered).tint(.red).accessibilityIdentifier("call.stop-screen-share")
            }
            #endif
            HStack(spacing: 8) {
                CallButton(title: "Микрофон", shortTitle: "Микр.", icon: call.muted ? "mic.slash" : "mic", color: call.muted ? .pink.opacity(0.85) : neutral, onVideo: onVideo, muted: call.muted) { call.setMuted(!call.muted) }
                    .accessibilityIdentifier("call.microphone")
                    .accessibilityValue(call.muted ? "Выключен" : "Включён")
                CallButton(title: "Камера", icon: call.cameraOn ? "video" : "video.slash", color: call.cameraOn ? accent : .pink.opacity(0.85), onVideo: onVideo, muted: !call.cameraOn) { Task { await call.toggleCamera() } }
                    .accessibilityIdentifier("call.camera")
                    .accessibilityValue(call.cameraOn ? "Включена" : "Выключена").disabled(call.cameraBusy || call.selfID.isEmpty)
                #if os(iOS)
                CallButton(title: "Игры", icon: "gamecontroller", color: neutral, highlighted: call.tablet?["open"] as? Bool == true, onVideo: onVideo) { call.openTablet() }
                    .disabled(call.tablet == nil || call.phase == .reconnecting).accessibilityIdentifier("call.tablet")
                #endif
                CallButton(title: "Ещё", icon: "ellipsis", color: neutral, onVideo: onVideo) { more = true }
                    .accessibilityIdentifier("call.more")
                CallButton(title: "Завершить", shortTitle: "Выйти", icon: "phone.down.fill", color: .white, destructive: true, onVideo: onVideo) { call.end() }
                    .accessibilityIdentifier("call.end")
            }.frame(maxWidth: 370).padding(.top, 4)
        }
    }
}

struct ParticipantCard: View {
    let participant: RoomParticipant
    let account: AccountStore
    let mirrorSelf: Bool
    var side: CGFloat = 170
    var tileSize: CGSize?
    var compact = false
    var expanded = false
    var presentation = false
    var cameraOnly = false
    var edgeToEdge = false
    @State private var pulse = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var body: some View {
        let call = account.calls
        let screen = cameraOnly ? nil : call.video(participantID: participant.id, source: "screen")
        let video = presentation ? screen : screen ?? call.video(participantID: participant.id)
        ZStack {
            if presentation {
                Color.black
            } else {
                LinearGradient(colors: [Brand.surface, Brand.background], startPoint: .topLeading, endPoint: .bottomTrailing)
                VStack(spacing: compact ? 4 : side < 150 ? 6 : 10) {
                    ProfileAvatar(name: participant.name, url: participant.avatar, client: account.client, size: compact ? 26 : min(96, side * 0.32))
                    identity.font(.system(size: compact ? 10 : side < 150 ? 12 : 14, weight: .semibold))
                    if !compact && side >= 150 { Text(call.connectionState(participant.id)).font(.system(size: 11)).foregroundStyle(Brand.muted).lineLimit(1) }
                    if !compact { activity }
                }.padding(compact ? 6 : 12)
            }
            if let video {
                #if os(iOS)
                let mirrored = screen == nil && participant.id == call.selfID && mirrorSelf && call.frontCamera
                #else
                let mirrored = screen == nil && participant.id == call.selfID && mirrorSelf
                #endif
                Group {
                    #if os(iOS)
                    FadingVideoSurface(track: video, mirrored: mirrored, fillsTile: screen == nil && (!expanded || edgeToEdge))
                        .id(video.trackId)
                    #else
                    RTCVideoSurface(track: video, mirrored: mirrored)
                        .scaleEffect(x: mirrored ? -1 : 1, y: 1)
                        .background(.black)
                    #endif
                }
                .frame(width: tileSize?.width ?? side, height: tileSize?.height ?? side).clipped().allowsHitTesting(false)
                .transition(.opacity)
                if !presentation && !edgeToEdge {
                    VStack { Spacer(); HStack { identity.font(.system(size: compact ? 10 : 12, weight: .semibold)); Spacer(minLength: 4); if !compact { activity } }.padding(compact ? 6 : 10).background(LinearGradient(colors: [.clear, .black.opacity(0.8)], startPoint: .top, endPoint: .bottom)) }
                        .foregroundStyle(.white)
                        .transition(.opacity)
                }
            }
        }
        .frame(width: tileSize?.width ?? side, height: tileSize?.height ?? side)
        .clipShape(RoundedRectangle(cornerRadius: presentation || edgeToEdge ? 0 : 20))
        .overlay(RoundedRectangle(cornerRadius: 20).stroke(Brand.accent.opacity(presentation || edgeToEdge ? 0 : call.participants.count == 1 ? (pulse ? 0.55 : 0.12) : 0.2), lineWidth: 1))
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.26), value: video?.trackId)
        .accessibilityElement(children: .ignore)
        .contentShape(.accessibility, RoundedRectangle(cornerRadius: presentation ? 0 : 20))
        .accessibilityLabel(spokenIdentity)
        .accessibilityValue(video == nil ? "Без видео" : screen != nil ? "Демонстрация экрана" : "Камера")
        .accessibilityIdentifier("call.participant.\(participant.id)")
        .onAppear { if !reduceMotion && !edgeToEdge { withAnimation(.easeInOut(duration: 1.2).repeatForever(autoreverses: true)) { pulse = true } } }
    }
    private var spokenIdentity: String {
        var parts = [participant.name]
        let isSelf = participant.id == account.calls.selfID
        if isSelf { parts.append("Вы") }
        if participant.isOwner { parts.append("Ведущий звонка") }
        if participant.deafened == true { parts.append("Звук звонка выключен") }
        else if participant.muted { parts.append("Микрофон выключен") }
        else if !isSelf { parts.append(account.calls.connectionState(participant.id)) }
        return parts.joined(separator: ", ")
    }
    private var identity: some View {
        HStack(spacing: 4) {
            Text(participant.name).lineLimit(1)
            if participant.id == account.calls.selfID { Text("вы").font(.system(size: 9, weight: .bold)).foregroundStyle(Brand.muted) }
            if participant.isOwner { Image(systemName: "crown.fill").font(.system(size: 10)).foregroundStyle(.yellow) }
        }
    }
    private var activity: some View {
        Group {
            if participant.deafened == true { Image(systemName: "speaker.slash.fill").foregroundStyle(Color.pink).accessibilityLabel("Звук звонка выключен") }
            else if participant.muted { Image(systemName: "mic.slash.fill").foregroundStyle(Color.pink).accessibilityLabel("Микрофон выключен") }
            else {
                HStack(spacing: 3) {
                    ForEach(0..<4) { index in
                        RoundedRectangle(cornerRadius: 2).fill(Brand.accent)
                            .frame(width: 3, height: 3 + min(1, account.calls.level(participant.id) * 6) * [12.0, 20.0, 16.0, 9.0][index])
                    }
                }.frame(width: 24, height: 22).animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: account.calls.level(participant.id))
            }
        }
    }
}

struct CallButton: View {
    @ScaledMetric(relativeTo: .caption2) private var labelSize: CGFloat = 10
    let title: String
    var shortTitle: String? = nil
    let icon: String
    let color: Color
    var destructive = false
    var highlighted = false
    var onVideo = false
    var muted = false
    let action: () -> Void
    var body: some View {
        Button(action: action) {
            VStack(spacing: 6) {
                Image(systemName: icon).font(.system(size: 22, weight: .regular))
                    .foregroundStyle(color)
                    .frame(minWidth: 44, maxWidth: 52, minHeight: 52, maxHeight: 52)
                    .background(destructive ? Color(red: 0.91, green: 0.23, blue: 0.34)
                                : muted ? Color.pink.opacity(onVideo ? 0.14 : 0.09)
                                : onVideo ? Color.white.opacity(highlighted ? 0.22 : 0.14) : Brand.surface.opacity(0.95), in: Circle())
                    .overlay(Circle().stroke(destructive ? .clear : onVideo ? .white.opacity(0.12) : Brand.stroke.opacity(0.65), lineWidth: 0.7))
                ViewThatFits(in: .horizontal) {
                    Text(title).fixedSize()
                    Text(shortTitle ?? title).lineLimit(1).minimumScaleFactor(0.72)
                }
                    .font(.system(size: labelSize, weight: .medium))
                    .foregroundStyle(onVideo ? Color.white.opacity(0.9) : Color.primary.opacity(0.8))
            }
            .frame(maxWidth: .infinity, minHeight: 76).contentShape(Rectangle())
        }.buttonStyle(CompactControlStyle()).accessibilityLabel(title)
    }
}

struct InviteToCallScreen: View {
    let account: AccountStore
    @Environment(\.dismiss) private var dismiss
    @State private var friends: [Friend] = []
    @State private var error: String?
    @State private var working = false
    var body: some View {
        NavigationStack {
            List {
                if let error { Text(error).foregroundStyle(.red) }
                ForEach(friends) { friend in
                    Button {
                        working = true
                        Task {
                            defer { working = false }
                            do { try await account.calls.invite(friend); dismiss() }
                            catch { self.error = error.localizedDescription }
                        }
                    } label: {
                        HStack { ProfileAvatar(name: friend.display_name, url: friend.avatarUrl, client: account.client); Text(friend.display_name); Spacer(); Image(systemName: "phone.badge.plus") }
                    }.disabled(working || account.calls.phase == .reconnecting || account.calls.participants.count >= 8 ||
                               account.calls.participants.contains(where: { $0.accountId == friend.id }) || account.calls.waiting.contains(where: { $0.id == friend.id }))
                }
            }
            .navigationTitle("Пригласить друзей")
            .toolbar { ToolbarItem { Button("Закрыть") { dismiss() } } }
            .task { do { friends = try await account.client.friends() } catch { self.error = error.localizedDescription } }
        }.presentationDetents([.medium, .large])
    }
}

#if os(iOS)
private struct FadingVideoSurface: View {
    let track: RTCVideoTrack
    let mirrored: Bool
    let fillsTile: Bool
    @State private var ready = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        RTCVideoSurface(track: track, mirrored: mirrored, fillsTile: fillsTile) {
            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.18)) { ready = true }
        }
        .background(.black)
        .opacity(ready ? 1 : 0)
    }
}

private struct RTCVideoSurface: UIViewRepresentable {
    let track: RTCVideoTrack
    let mirrored: Bool
    let fillsTile: Bool
    let onFirstFrame: () -> Void
    func makeCoordinator() -> Coordinator { Coordinator() }
    func makeUIView(context: Context) -> RTCMTLVideoView {
        let view = RTCMTLVideoView(frame: .zero)
        configure(view, coordinator: context.coordinator)
        return view
    }
    func updateUIView(_ view: RTCMTLVideoView, context: Context) {
        configure(view, coordinator: context.coordinator)
    }
    private func configure(_ view: RTCMTLVideoView, coordinator: Coordinator) {
        let mode: UIView.ContentMode = fillsTile ? .scaleAspectFill : .scaleAspectFit
        if view.videoContentMode != mode { view.videoContentMode = mode }
        let transform = CGAffineTransform(scaleX: mirrored ? -1 : 1, y: 1)
        if view.transform != transform { view.transform = transform }
        coordinator.onFirstFrame = onFirstFrame
        coordinator.attach(track, view)
    }
    static func dismantleUIView(_ view: RTCMTLVideoView, coordinator: Coordinator) { coordinator.detach() }
    final class Coordinator {
        private var track: RTCVideoTrack?
        private var renderer: Renderer?
        var onFirstFrame: (() -> Void)?

        func attach(_ value: RTCVideoTrack, _ view: RTCMTLVideoView) {
            guard track !== value else { return }
            detach()
            let renderer = Renderer(view: view)
            renderer.firstFrame = { [weak self, weak renderer] in
                DispatchQueue.main.async { [weak self, weak renderer] in
                    guard let self, let renderer, self.renderer === renderer else { return }
                    self.onFirstFrame?()
                }
            }
            track = value
            self.renderer = renderer
            value.add(renderer)
        }

        func detach() {
            if let renderer { track?.remove(renderer) }
            track = nil
            renderer = nil
        }
    }

    private final class Renderer: NSObject, RTCVideoRenderer {
        private weak var view: RTCMTLVideoView?
        private let lock = NSLock()
        var firstFrame: (() -> Void)?

        init(view: RTCMTLVideoView) { self.view = view }
        func setSize(_ size: CGSize) { view?.setSize(size) }
        func renderFrame(_ frame: RTCVideoFrame?) {
            view?.renderFrame(frame)
            guard frame != nil else { return }
            lock.lock()
            let notify = firstFrame
            firstFrame = nil
            lock.unlock()
            notify?()
        }
    }
}
#else
struct RTCVideoSurface: NSViewRepresentable {
    let track: RTCVideoTrack
    let mirrored: Bool
    func makeCoordinator() -> Coordinator { Coordinator() }
    func makeNSView(context: Context) -> RTCMTLNSVideoView { let view = RTCMTLNSVideoView(frame: .zero); context.coordinator.attach(track, view); return view }
    func updateNSView(_ view: RTCMTLNSVideoView, context: Context) { context.coordinator.attach(track, view) }
    static func dismantleNSView(_ view: RTCMTLNSVideoView, coordinator: Coordinator) { coordinator.detach(view) }
    final class Coordinator {
        var track: RTCVideoTrack?
        func attach(_ value: RTCVideoTrack, _ view: RTCMTLNSVideoView) { if track !== value { track?.remove(view); track = value; value.add(view) } }
        func detach(_ view: RTCMTLNSVideoView) { track?.remove(view); track = nil }
    }
}
#endif
