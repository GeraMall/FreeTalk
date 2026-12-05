package io.freetalk.mobile

import android.content.Context
import android.content.Intent
import android.media.AudioManager
import android.media.AudioDeviceInfo
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.projection.MediaProjection
import android.hardware.display.DisplayManager
import android.view.Display
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.compose.runtime.*
import org.json.JSONObject
import org.webrtc.*
import org.webrtc.audio.JavaAudioDeviceModule
import java.nio.ByteBuffer

class NativeCallMedia(private val context: Context, private val signal: RoomSignaling) {
    lateinit var egl: EglBase; private set
    private val main = Handler(Looper.getMainLooper())
    private val trace = CallDiagnostics.begin(signal.fileOrigin)
    private val audioManager = context.getSystemService(AudioManager::class.java)
    private val previousMode = audioManager.mode
    private val previousSpeaker = audioManager.isSpeakerphoneOn
    private val previousDevice = if (Build.VERSION.SDK_INT >= 31) audioManager.communicationDevice else null
    private val focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
        .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
        .setOnAudioFocusChangeListener { change -> if (change < 0) post { changeMuted(true); error = "Микрофон выключен: звук занят другим звонком" } }.build()
    private lateinit var module: JavaAudioDeviceModule
    private lateinit var factory: PeerConnectionFactory
    private lateinit var audioSource: AudioSource
    private lateinit var audio: AudioTrack
    private var processingKey = ""
    private var inputPreference = ""
    private var outputPreference = ""
    @Volatile private var pushToTalk = false
    private val microphoneGate = NativeMicrophoneGate()
    @Volatile private var transmitting = false
    @Volatile private var captureMuted = true
    @Volatile internal var microphoneFrames = 0; private set
    private var lastOutputGain = -1.0
    private var stopped = false
    @Volatile private var lastSpeechAt = 0L
    @Volatile private var microphoneLevel = 0f
    var levels by mutableStateOf(emptyMap<String, Float>()); private set
    var ready by mutableStateOf(false); private set
    var muted by mutableStateOf(true); private set
    var deafened by mutableStateOf(false); private set
    private var mutedBeforeDeafen = false
    var camera by mutableStateOf(false); private set
    var cameraStarting by mutableStateOf(false); private set
    var sharing by mutableStateOf(false); private set
    var error by mutableStateOf(""); private set
    var speaking by mutableStateOf(emptySet<String>()); private set
    var videos by mutableStateOf(emptyMap<String, VideoTrack>()); private set
    var connections by mutableStateOf(emptyMap<String, String>()); private set
    private var ice = emptyList<PeerConnection.IceServer>()
    private var lastRetryAt = -5_000L
    private val peers = mutableMapOf<String, Peer>()
    private val captures = mutableMapOf<String, Capture>()
    private val displays = context.getSystemService(DisplayManager::class.java)
    private var displayListener: DisplayManager.DisplayListener? = null
    private var screenQuality = ScreenShareQuality()
    private var screenSize: Pair<Int, Int>? = null
    private var cameraAttempt = 0
    private var captureGeneration = 0L
    private var cameraTimeout: Runnable? = null
    private val receiveSignal: (JSONObject) -> Unit = { message -> post { accept(message) } }
    private data class Capture(val capturer: VideoCapturer, val source: VideoSource, val helper: SurfaceTextureHelper, val track: VideoTrack)
    private data class SenderBinding(val sender: RtpSender, val transceiver: RtpTransceiver)
    private class Peer(val pc: PeerConnection) {
        var ignore = false
        val operations = SdpOperationQueue()
        var negotiationPending = false
        val candidates = mutableListOf<IceCandidate>()
        val channels = mutableListOf<DataChannel>()
        val senders = mutableMapOf<String, SenderBinding>()
        val remoteTracks = mutableMapOf<String, VideoTrack>()
        val remoteTracksByMid = mutableMapOf<String, VideoTrack>()
        var remoteSources: JSONObject? = null
        var state = PeerConnection.PeerConnectionState.NEW
        var lastRtpSnapshotAt = 0L
    }
    init {
      try {
        trace.event("media-initializing")
        egl = EglBase.create()
        audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
        selectDefaultRoute()
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(context).createInitializationOptions())
        module = JavaAudioDeviceModule.builder(context).setAudioFormat(android.media.AudioFormat.ENCODING_PCM_16BIT)
            .setUseHardwareAcousticEchoCanceler(false).setUseHardwareNoiseSuppressor(false)
            .setAudioBufferCallback { buffer, _, _, _, bytes, timestamp ->
                val now = android.os.SystemClock.elapsedRealtime()
                transmitting = microphoneGate.process(buffer, bytes, now, NativeSettingsStore.number("vadThreshold", .015),
                    NativeSettingsStore.string("transmissionMode", "voice-activation"), pushToTalk, captureMuted,
                    NativeSettingsStore.boolean("typingAttenuation") && now < NativeSettingsStore.typingUntil,
                    NativeSettingsStore.boolean("comfortNoise", false))
                microphoneLevel = (microphoneGate.level * 3.2f).coerceIn(0f, 1f)
                NativeSettingsStore.inputLevel = microphoneGate.level
                lastSpeechAt = microphoneGate.lastSpeechAt
                microphoneFrames++
                timestamp
            }.createAudioDeviceModule()
        factory = PeerConnectionFactory.builder().setAudioDeviceModule(module)
            .setVideoEncoderFactory(DefaultVideoEncoderFactory(egl.eglBaseContext, true, true))
            .setVideoDecoderFactory(DefaultVideoDecoderFactory(egl.eglBaseContext)).createPeerConnectionFactory()
        processingKey = processingPreferences()
        audioSource = configuredAudioSource()
        audio = factory.createAudioTrack("microphone", audioSource)
        applySettings()
        val audioFocusGranted = audioManager.requestAudioFocus(focus) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        signal.onSignal = receiveSignal
        val pending = signal.pendingSignals.toList()
        signal.pendingSignals.clear()
        signal.latestIceConfig?.let(::accept)
        pending.forEach(::accept)
        signal.room.peers.filter { it.id != signal.room.selfId }.forEach { ensure(it.id) }
        ready = true
        changeMuted(!audioFocusGranted)
        post { stats.run() }
        trace.event("media-ready")
      } catch (failure: Exception) {
        trace.event("media-start-failed", value = failure.javaClass.simpleName)
        close()
        throw failure
      }
    }
    private fun fail(failure: Exception) {
        trace.event("media-failed", value = failure.javaClass.simpleName)
        close()
        error = "Не удалось подключить медиа"
    }
    private fun post(action: () -> Unit) { main.post {
        if (!stopped) try { action() } catch (failure: Exception) { fail(failure) }
    } }
    private fun observer(failure: (String?) -> Unit, success: () -> Unit) = object : SdpObserver {
        override fun onCreateSuccess(sdp: SessionDescription?) {}
        override fun onSetSuccess() = post(success)
        override fun onCreateFailure(message: String?) = post { failure(message) }
        override fun onSetFailure(message: String?) = post { failure(message) }
    }
    private fun ensure(id: String): Peer {
        peers[id]?.let { return it }
        val config = PeerConnection.RTCConfiguration(ice).apply { sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN }
        val pc = factory.createPeerConnection(config, object : PeerConnection.Observer {
            override fun onSignalingChange(state: PeerConnection.SignalingState?) = post { trace.event("sdp-state", id, state?.name) }
            override fun onConnectionChange(state: PeerConnection.PeerConnectionState?) = post {
                trace.event("transport-state", id, state?.name)
                if (state != null) peers[id]?.state = state
                if (state == PeerConnection.PeerConnectionState.CONNECTED) connections = connections + (id to "Подключён")
                if (state == PeerConnection.PeerConnectionState.FAILED) connections = connections + (id to "Ошибка связи")
            }
            override fun onIceConnectionChange(state: PeerConnection.IceConnectionState?) = post {
                trace.event("ice-state", id, state?.name)
                connections = connections + (id to when (state) {
                    PeerConnection.IceConnectionState.CONNECTED, PeerConnection.IceConnectionState.COMPLETED ->
                        if (peers[id]?.state == PeerConnection.PeerConnectionState.CONNECTED) "Подключён" else "Подключение…"
                    PeerConnection.IceConnectionState.FAILED -> "Ошибка связи"
                    PeerConnection.IceConnectionState.DISCONNECTED -> "Связь потеряна"
                    else -> "Подключение…"
                })
                if (state == PeerConnection.IceConnectionState.CONNECTED || state == PeerConnection.IceConnectionState.COMPLETED) {
                    peers[id]?.let(::publishVideo)
                }
                if (state == PeerConnection.IceConnectionState.FAILED) peers[id]?.pc?.restartIce()
            }
            override fun onIceConnectionReceivingChange(receiving: Boolean) {}
            override fun onIceGatheringChange(state: PeerConnection.IceGatheringState?) = post { trace.event("ice-gathering", id, state?.name) }
            override fun onIceCandidate(c: IceCandidate) { post {
                trace.count("local-candidate")
                if (!signal.send(JSONObject().put("type", "ice-candidate").put("to", id).put("candidate", JSONObject().put("candidate", c.sdp).put("sdpMid", c.sdpMid).put("sdpMLineIndex", c.sdpMLineIndex)))) trace.event("signal-send-failed", id, "candidate")
            } }
            override fun onIceCandidatesRemoved(c: Array<out IceCandidate>?) {}
            override fun onAddStream(stream: MediaStream?) {}
            override fun onRemoveStream(stream: MediaStream?) {}
            override fun onDataChannel(channel: DataChannel) = post { channel(id, channel) }
            override fun onRenegotiationNeeded() = post { negotiate(id) }
            override fun onAddTrack(receiver: RtpReceiver, streams: Array<out MediaStream>) = post {
                val track = receiver.track()
                if (track is AudioTrack) { track.setEnabled(!deafened); track.setVolume(outputGain()) }
                if (track is VideoTrack) { peers[id]?.remoteTracks?.put(track.id(), track); refreshRemoteVideo(id) }
            }
            override fun onTrack(transceiver: RtpTransceiver) {
                // Capture these from the observer. getTransceivers() disposes the Java
                // wrappers returned by addTransceiver() in the bundled WebRTC SDK.
                if (stopped) return
                val received = try { transceiver.mid to transceiver.receiver.track() }
                    catch (failure: Exception) { post { throw failure }; return }
                val (mid, track) = received
                post {
                    if (track is VideoTrack) {
                        val p = peers[id] ?: return@post
                        if (mid != null) p.remoteTracksByMid[mid] = track
                        p.remoteTracks[track.id()] = track
                        refreshRemoteVideo(id)
                    }
                }
            }
        }) ?: error("Не удалось создать медиасоединение")
        val peer = Peer(pc); peers[id] = peer
        trace.event("peer-created", id)
        pc.addTrack(audio, listOf("audio"))
        captures.forEach { (source, c) ->
            if (videos.containsKey("self:$source")) peer.senders[source] = addVideoSender(pc, source, c.track)
        }
        if (signal.room.selfId < id) channel(id, pc.createDataChannel("freetalk-video-state-v1", DataChannel.Init()))
        return peer
    }
    private fun negotiate(id: String) {
        val p = peers[id] ?: return
        p.negotiationPending = true
        p.operations.submit { done ->
            if (peers[id] !== p || !p.negotiationPending || p.pc.signalingState() != PeerConnection.SignalingState.STABLE) done()
            else { p.negotiationPending = false; createDescription(id, p, true, done) }
        }
    }
    private fun createDescription(id: String, p: Peer, offer: Boolean, done: () -> Unit) {
        val fail: (String?) -> Unit = { message ->
            trace.event("sdp-create-failed", id, if (offer) "offer" else "answer")
            if (peers[id] === p) error = message ?: "Ошибка подключения"
            done()
        }
        val obs = object : SdpObserver {
            override fun onCreateSuccess(sdp: SessionDescription) = post {
                if (peers[id] !== p) { done(); return@post }
                p.pc.setLocalDescription(observer(fail) {
                    if (peers[id] !== p) { done(); return@observer }
                    val kind = if (offer) "offer" else "answer"
                    trace.event("local-description", id, kind)
                    if (!signal.send(JSONObject().put("type", kind).put("to", id)
                        .put("description", JSONObject().put("type", sdp.type.canonicalForm()).put("sdp", sdp.description)))) trace.event("signal-send-failed", id, kind)
                    publishVideo(p)
                    done()
                    if (!offer && p.negotiationPending) negotiate(id)
                }, sdp)
            }
            override fun onCreateFailure(message: String?) = post { fail(message) }
            override fun onSetSuccess() {}
            override fun onSetFailure(message: String?) {}
        }
        if (offer) p.pc.createOffer(obs, MediaConstraints()) else p.pc.createAnswer(obs, MediaConstraints())
    }
    fun accept(j: JSONObject) {
        if (stopped) return
        when (j.optString("type")) {
            "ice-config" -> {
                val list = j.getJSONArray("iceServers")
                val updated = (0 until list.length()).map { i ->
                    val s = list.getJSONObject(i); val urls = s.optJSONArray("urls")
                    PeerConnection.IceServer.builder(if (urls == null) listOf(s.getString("urls")) else (0 until urls.length()).map { urls.getString(it) })
                        .setUsername(s.optString("username")).setPassword(s.optString("credential")).createIceServer()
                }
                val changed = !sameIceServers(updated, ice)
                ice = updated
                trace.event("ice-config", value = if (ice.any { s -> s.urls.any { it.startsWith("turn:") || it.startsWith("turns:") } }) "TURN-available" else "STUN-only")
                if (changed) peers.forEach { (id, p) ->
                    val applied = p.pc.setConfiguration(PeerConnection.RTCConfiguration(ice).apply { sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN })
                    trace.event("ice-config-applied", id, applied.toString())
                    // Credentials can arrive after initial gathering. Match desktop recovery,
                    // without restarting an already working media connection.
                    if (applied && p.state != PeerConnection.PeerConnectionState.CONNECTED) p.pc.restartIce()
                }
            }
            "participant-joined" -> ensure(j.getJSONObject("participant").getString("id"))
            "participant-left" -> {
                val id = j.getString("participantId"); videos = videos.filterKeys { !it.startsWith("$id:") }
                peers.remove(id)?.let { it.operations.close(); it.pc.close() }; connections = connections - id
            }
            "offer", "answer" -> {
                val id = j.getString("from"); val p = ensure(id); val offer = j.getString("type") == "offer"
                trace.event("remote-description", id, j.getString("type"))
                val description = j.getJSONObject("description")
                p.operations.submit { done ->
                    if (peers[id] !== p) { done(); return@submit }
                    // A delayed answer to a rolled-back offer must not touch a stable connection.
                    if (!offer && p.pc.signalingState() != PeerConnection.SignalingState.HAVE_LOCAL_OFFER) {
                        done(); return@submit
                    }
                    val collision = offer && p.pc.signalingState() != PeerConnection.SignalingState.STABLE
                    p.ignore = collision && signal.room.selfId < id
                    if (p.ignore) { trace.event("offer-collision-ignored", id); done(); return@submit }
                    val fail: (String?) -> Unit = { message -> trace.event("sdp-apply-failed", id); error = message ?: "Ошибка подключения"; done() }
                    val apply = {
                        p.pc.setRemoteDescription(observer(fail) {
                            if (peers[id] !== p) { done(); return@observer }
                            p.candidates.forEach { p.pc.addIceCandidate(it) }; p.candidates.clear()
                            if (offer) createDescription(id, p, false, done)
                            else {
                                done()
                                if (p.negotiationPending) negotiate(id)
                            }
                        }, SessionDescription(if (offer) SessionDescription.Type.OFFER else SessionDescription.Type.ANSWER, description.getString("sdp")))
                    }
                    if (collision) p.pc.setLocalDescription(observer(fail, apply), SessionDescription(SessionDescription.Type.ROLLBACK, ""))
                    else apply()
                }
            }
            "ice-candidate" -> {
                trace.count("remote-candidate")
                val p = ensure(j.getString("from"))
                val c = j.getJSONObject("candidate"); val candidate = IceCandidate(if (c.isNull("sdpMid")) null else c.optString("sdpMid"), c.optInt("sdpMLineIndex"), c.getString("candidate"))
                p.operations.submit { done ->
                    if (!p.ignore) {
                        if (p.pc.remoteDescription == null) { if (p.candidates.size < 128) p.candidates.add(candidate) } else p.pc.addIceCandidate(candidate)
                    }
                    done()
                }
            }
            "force-mute" -> changeMuted(true)
        }
    }
    fun retryConnection() {
        val now = android.os.SystemClock.elapsedRealtime()
        if (stopped || now - lastRetryAt < 5_000) return
        lastRetryAt = now
        error = ""
        peers.filterValues { it.state != PeerConnection.PeerConnectionState.CONNECTED }.forEach { (id, p) ->
            trace.event("manual-ice-restart", id)
            connections = connections + (id to "Подключение…")
            p.pc.restartIce()
        }
    }
    private fun channel(id: String, c: DataChannel) {
        val p = peers[id] ?: return
        p.channels.add(c)
        c.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previous: Long) {}
            override fun onStateChange() = post {
                if (c.state() == DataChannel.State.OPEN) {
                    sendData(c, JSONObject().put("version", 2).put("request", "video-state"))
                    publishVideo(p)
                }
            }
            override fun onMessage(buffer: DataChannel.Buffer) {
                if (buffer.binary) return
                // WebRTC owns the callback buffer; copy before dispatching to the UI thread.
                val bytes = ByteArray(buffer.data.remaining()); buffer.data.get(bytes)
                post {
                    val message = runCatching { JSONObject(String(bytes, Charsets.UTF_8)) }.getOrNull() ?: return@post
                    if (message.optString("request") == "video-state") publishVideo(p)
                    message.optJSONObject("sources")?.let { p.remoteSources = it; refreshRemoteVideo(id) }
                }
            }
        })
    }
    private fun refreshRemoteVideo(id: String) {
        val p = peers[id] ?: return
        val sources = p.remoteSources
        val mapped = buildMap<String, VideoTrack> {
            if (sources == null) p.remoteTracks.values.firstOrNull()?.let { put("$id:camera", it) }
            else listOf("camera", "screen").forEach { sourceName ->
                val source = sources.optJSONObject(sourceName)
                if (source?.optBoolean("active") == true) {
                    val mid = source.optString("mid").takeIf { it.isNotBlank() && it != "null" }
                    val trackId = source.optString("trackId")
                    // replaceTrack preserves the receiver identity even when the sender's
                    // trackId changes. The negotiated MID is the authoritative binding.
                    val track = if (mid != null) p.remoteTracksByMid[mid] else p.remoteTracks[trackId]
                    track?.let { put("$id:$sourceName", it) }
                }
            }
        }
        videos = videos.filterKeys { !it.startsWith("$id:") } + mapped
    }
    private fun publishVideo(p: Peer) {
        val sources = JSONObject()
        listOf("camera", "screen").forEach { source ->
            val binding = p.senders[source]
            val mid = binding?.transceiver?.mid
            val track = videos["self:$source"]
            sources.put(source, JSONObject().put("active", track != null).put("mid", mid ?: JSONObject.NULL).put("trackId", track?.id() ?: JSONObject.NULL))
        }
        val message = JSONObject().put("version", 2).put("sources", sources)
        p.channels.filter { it.state() == DataChannel.State.OPEN }.forEach { sendData(it, message) }
    }
    private fun sendData(channel: DataChannel, message: JSONObject) {
        channel.send(DataChannel.Buffer(ByteBuffer.wrap(message.toString().toByteArray(Charsets.UTF_8)), false))
    }
    private fun addVideoSender(pc: PeerConnection, source: String, track: VideoTrack): SenderBinding {
        val transceiver = pc.addTransceiver(
            track,
            RtpTransceiver.RtpTransceiverInit(
                RtpTransceiver.RtpTransceiverDirection.SEND_ONLY,
                listOf(source),
            ),
        )
        val sender = transceiver.sender
        configureVideoSender(sender, source)
        return SenderBinding(sender, transceiver)
    }
    private fun configureVideoSender(sender: RtpSender, source: String) {
        if (source == "screen") {
            val params = sender.parameters
            params.degradationPreference = when (screenQuality.content) {
                ShareContent.Text -> RtpParameters.DegradationPreference.MAINTAIN_RESOLUTION
                ShareContent.Video -> RtpParameters.DegradationPreference.MAINTAIN_FRAMERATE
                ShareContent.Balanced -> RtpParameters.DegradationPreference.BALANCED
            }
            params.encodings.forEach { it.maxFramerate = screenQuality.fps }
            sender.setParameters(params)
        }
    }
    private fun processingPreferences() = listOf("echoCancellation", "autoGainControl", "noiseSuppression").joinToString { NativeSettingsStore.boolean(it).toString() }
    private fun configuredAudioSource() = factory.createAudioSource(MediaConstraints().apply {
        mapOf("googEchoCancellation" to "echoCancellation", "googAutoGainControl" to "autoGainControl", "googNoiseSuppression" to "noiseSuppression").forEach { (constraint, setting) ->
            optional.add(MediaConstraints.KeyValuePair(constraint, NativeSettingsStore.boolean(setting).toString()))
        }
    })
    // Hard mute can disable the track; VAD/PTT/typing keep capture alive and gate PCM.
    private fun updateMicrophoneGate() {
        captureMuted = stopped || muted || deafened
        if (::audio.isInitialized) audio.setEnabled(!captureMuted)
    }
    private fun outputGain(): Double = NativeSettingsStore.number("outputVolume", .85) *
        (if (NativeSettingsStore.boolean("echoDucking") && transmitting && !muted && android.os.SystemClock.elapsedRealtime() - lastSpeechAt < 400)
            NativeSettingsStore.number("echoDuckingLevel", .4) else 1.0)
    fun pushToTalk(value: Boolean) { if (!stopped) { pushToTalk = value; updateMicrophoneGate() } }
    fun applySettings() {
        if (stopped) return
        val selectedInput = NativeSettingsStore.string("inputDeviceId")
        if (selectedInput != inputPreference) {
            module.setPreferredInputDevice(audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS).firstOrNull { "native:${it.id}" == selectedInput })
            inputPreference = selectedInput
        }
        val selectedOutput = NativeSettingsStore.string("outputDeviceId")
        if (selectedOutput != outputPreference) {
            selectedOutput.removePrefix("native:").toIntOrNull()?.let(::route) ?: selectDefaultRoute()
            outputPreference = selectedOutput
        }
        val nextProcessing = processingPreferences()
        if (nextProcessing != processingKey) {
            val source = configuredAudioSource(); val track = factory.createAudioTrack("microphone", source)
            val senders = peers.values.flatMap { it.pc.senders }.filter { it.track()?.kind() == "audio" }
            try {
                senders.forEach { check(it.setTrack(track, false)) }
                val oldTrack = audio; val oldSource = audioSource
                audio = track; audioSource = source; processingKey = nextProcessing
                oldTrack.dispose(); oldSource.dispose()
            } catch (_: Exception) {
                senders.forEach { it.setTrack(audio, false) }; track.dispose(); source.dispose()
                error = "Не удалось применить настройки микрофона. Повторите подключение."
            }
        }
        updateMicrophoneGate()
    }
    private fun publishAudioState() {
        updateMicrophoneGate()
        peers.values.forEach { peer -> peer.pc.receivers.forEach { receiver ->
            (receiver.track() as? AudioTrack)?.setEnabled(!deafened)
        } }
        val state = JSONObject().put("type", "mute-changed").put("muted", muted).put("deafened", deafened)
        signal.room.accept(JSONObject(state.toString()).put("participantId", signal.room.selfId))
        signal.send(state)
    }
    fun changeMuted(value: Boolean) {
        if (stopped) return
        if (!value && deafened) deafened = false
        muted = value
        publishAudioState()
    }
    fun changeDeafened(value: Boolean) {
        if (stopped) return
        if (value == deafened) return
        if (value) { mutedBeforeDeafen = muted; muted = true } else muted = mutedBeforeDeafen
        deafened = value
        publishAudioState()
    }
    fun startCamera() {
        if (stopped || camera || cameraStarting) return
        val attempt = ++cameraAttempt
        cameraStarting = true
        error = ""
        runCatching {
            val enumerator = if (Camera2Enumerator.isSupported(context)) Camera2Enumerator(context) else Camera1Enumerator(true)
            val selected = NativeSettingsStore.string("cameraDeviceId")
            val name = enumerator.deviceNames.firstOrNull { "native:$it" == selected }
                ?: enumerator.deviceNames.firstOrNull { enumerator.isFrontFacing(it) }
                ?: enumerator.deviceNames.firstOrNull() ?: error("Камера недоступна")
            val format = preferredCameraFormat(enumerator.getSupportedFormats(name).orEmpty().map {
                CameraCaptureFormat(it.width, it.height, it.framerate.min / 1000, it.framerate.max / 1000)
            }) ?: CameraCaptureFormat(640, 480, 24, 24)
            val capturer = checkNotNull(enumerator.createCapturer(name, object : CameraVideoCapturer.CameraEventsHandler {
                override fun onCameraOpening(cameraName: String) = Unit
                override fun onCameraClosed() = Unit
                override fun onCameraError(message: String) = post { failCamera(attempt) }
                override fun onCameraDisconnected() = post { failCamera(attempt) }
                override fun onCameraFreezed(message: String) = post { failCamera(attempt) }
                override fun onFirstFrameAvailable() = post {
                    if (cameraAttempt == attempt && cameraStarting) {
                        captures["camera"]?.let {
                            clearCameraTimeout()
                            cameraStarting = false
                            camera = true
                            runCatching { publishCapture("camera", it.track) }.onFailure { failCamera(attempt) }
                        }
                    }
                }
            }))
            startCapture("camera", capturer, format.width, format.height, format.fps, publish = false)
            cameraTimeout = Runnable { failCamera(attempt) }.also { main.postDelayed(it, 10_000) }
        }.onFailure { failCamera(attempt) }
    }

    private fun clearCameraTimeout() {
        cameraTimeout?.let(main::removeCallbacks)
        cameraTimeout = null
    }

    private fun failCamera(attempt: Int) {
        if (attempt != cameraAttempt || stopped) return
        stopCapture("camera")
        error = "Камера недоступна"
    }

    fun switchCamera() {
        val attempt = cameraAttempt
        (captures["camera"]?.capturer as? CameraVideoCapturer)?.switchCamera(object : CameraVideoCapturer.CameraSwitchHandler {
            override fun onCameraSwitchDone(isFrontCamera: Boolean) = post { if (attempt == cameraAttempt) error = "" }
            override fun onCameraSwitchError(message: String?) = post { if (attempt == cameraAttempt) error = "Не удалось переключить камеру" }
        })
    }
    fun startScreen(data: Intent) {
        if (sharing || stopped) return
        runCatching {
            screenQuality = MobilePreferences.shareQuality
            lateinit var capturer: ScreenCapturerAndroid
            fun resize(width: Int, height: Int) {
                val capture = captures["screen"] ?: return
                if (capture.capturer !== capturer || width <= 0 || height <= 0) return
                val size = screenQuality.dimensions(width, height)
                if (size == screenSize) return
                runCatching {
                    capturer.changeCaptureFormat(size.first, size.second, screenQuality.fps)
                    capture.source.adaptOutputFormat(size.first, size.second, screenQuality.fps)
                    screenSize = size
                }.onFailure { error = it.message ?: "Не удалось изменить разрешение" }
            }
            capturer = ScreenCapturerAndroid(data, object : MediaProjection.Callback() {
                override fun onStop() = post { if (captures["screen"]?.capturer === capturer) stopCapture("screen") }
                override fun onCapturedContentResize(width: Int, height: Int) = post { resize(width, height) }
            })
            val display = physicalDisplaySize()
            val size = screenQuality.dimensions(display.x, display.y)
            startCapture("screen", capturer, size.first, size.second, screenQuality.fps)
            screenSize = size
            sharing = true
            // API 34+ reports the actual captured app/window. Older versions capture the full display.
            if (Build.VERSION.SDK_INT < 34) {
                val listener = object : DisplayManager.DisplayListener {
                    override fun onDisplayAdded(id: Int) {}
                    override fun onDisplayRemoved(id: Int) {}
                    override fun onDisplayChanged(id: Int) {
                        if (id == Display.DEFAULT_DISPLAY) physicalDisplaySize().let { resize(it.x, it.y) }
                    }
                }
                displays.registerDisplayListener(listener, main)
                displayListener = listener
            }
        }.onFailure { stopCapture("screen"); error = it.message ?: "Не удалось показать экран" }
    }
    @Suppress("DEPRECATION")
    private fun physicalDisplaySize(): android.graphics.Point {
        val metrics = context.resources.displayMetrics
        return android.graphics.Point(metrics.widthPixels, metrics.heightPixels).also {
            displays.getDisplay(Display.DEFAULT_DISPLAY)?.getRealSize(it)
        }
    }
    private fun startCapture(name: String, capturer: VideoCapturer, width: Int, height: Int, fps: Int, publish: Boolean = true) {
        if (captures.containsKey(name)) return
        val source = factory.createVideoSource(name == "screen")
        val helper = SurfaceTextureHelper.create("capture-$name", egl.eglBaseContext)
        // A restarted capture is a new track. Reusing "camera"/"screen" lets the
        // remote source announcement bind to an old receiver before SDP catches up.
        val track = factory.createVideoTrack("$name-${++captureGeneration}", source)
        try {
            if (name == "screen") source.adaptOutputFormat(width, height, fps)
            capturer.initialize(helper, context, source.capturerObserver)
            capturer.startCapture(width, height, fps)
        }
        catch (e: Exception) { capturer.dispose(); helper.dispose(); track.dispose(); source.dispose(); throw e }
        captures[name] = Capture(capturer, source, helper, track)
        if (publish) publishCapture(name, track)
    }
    private fun publishCapture(name: String, track: VideoTrack) {
        videos = videos + ("self:$name" to track)
        peers.forEach { (id, p) ->
            val existing = p.senders[name]
            if (existing == null) {
                p.senders[name] = addVideoSender(p.pc, name, track)
                negotiate(id)
            } else {
                check(existing.sender.setTrack(track, false)) { "Не удалось подключить видео" }
                configureVideoSender(existing.sender, name)
            }
            publishVideo(p)
        }
    }
    fun stopCapture(name: String) {
        if (name == "camera") {
            cameraAttempt++
            clearCameraTimeout()
            cameraStarting = false
            camera = false
        }
        val c = captures.remove(name) ?: return
        if (name == "screen") {
            displayListener?.let(displays::unregisterDisplayListener)
            displayListener = null
            screenSize = null
        }
        val key = "self:$name"
        if (videos.containsKey(key)) {
            videos = videos - key
            c.track.setEnabled(false)
            // Keep one negotiated sender per source. Camera toggles do not add SDP
            // sections or leave stale receivers behind; the inactive state hides it.
            peers.values.forEach { p -> p.senders[name]?.sender?.setTrack(null, false); publishVideo(p) }
        }
        runCatching { c.capturer.stopCapture() }; c.capturer.dispose(); c.helper.dispose(); c.track.dispose(); c.source.dispose()
        if (name == "screen") sharing = false
    }
    @Suppress("DEPRECATION")
    private fun selectDefaultRoute() {
        val external = setOf(AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
            AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_BLUETOOTH_SCO, AudioDeviceInfo.TYPE_BLE_HEADSET)
        if (Build.VERSION.SDK_INT >= 31) {
            val devices = audioManager.availableCommunicationDevices
            val device = devices.firstOrNull { it.type in external }
                ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
            if (device != null && !audioManager.setCommunicationDevice(device)) error = "Выберите устройство звука в меню микрофона"
        } else {
            val devices = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
            audioManager.isSpeakerphoneOn = devices.none { it.type in external }
            if (devices.any { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO }) audioManager.startBluetoothSco()
        }
    }
    fun routes(): List<Pair<Int, String>> = if (Build.VERSION.SDK_INT >= 31) audioManager.availableCommunicationDevices.map { it.id to when (it.type) {
        AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> "Динамик"
        AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> "Телефон"
        else -> it.productName.toString()
    } } else listOf(-1 to "Телефон / наушники", -2 to "Динамик", -3 to "Bluetooth")
    @Suppress("DEPRECATION")
    fun route(id: Int) {
        if (Build.VERSION.SDK_INT >= 31) {
            val device = audioManager.availableCommunicationDevices.firstOrNull { it.id == id } ?: return
            if (!audioManager.setCommunicationDevice(device)) error = "Не удалось переключить звук"
        } else { audioManager.isSpeakerphoneOn = id == -2; if (id == -3) audioManager.startBluetoothSco() else audioManager.stopBluetoothSco() }
    }
    private val stats: Runnable = object : Runnable {
        override fun run() {
            if (stopped) return
            updateMicrophoneGate()
            val gain = outputGain()
            if (gain != lastOutputGain) {
                peers.values.forEach { it.pc.receivers.forEach { receiver -> (receiver.track() as? AudioTrack)?.setVolume(gain) } }
                lastOutputGain = gain
            }
            levels = levels + (signal.room.selfId to if (muted || !transmitting) 0f else microphoneLevel)
            speaking = (speaking - signal.room.selfId) + if (!muted && transmitting && android.os.SystemClock.elapsedRealtime() - lastSpeechAt < 400) setOf(signal.room.selfId) else emptySet()
            peers.forEach { (id, p) -> p.pc.getStats { report ->
                val now = android.os.SystemClock.elapsedRealtime()
                if (now - p.lastRtpSnapshotAt >= 5_000) {
                    p.lastRtpSnapshotAt = now
                    for (type in listOf("inbound-rtp", "outbound-rtp")) {
                        val packets = report.statsMap.values.filter { it.type == type && (it.members["kind"] == "audio" || it.members["mediaType"] == "audio") }
                            .sumOf { (it.members[if (type == "inbound-rtp") "packetsReceived" else "packetsSent"] as? Number)?.toLong() ?: 0L }
                        trace.event(type, id, packets.toString())
                    }
                    val pair = report.statsMap.values.firstOrNull {
                        it.type == "candidate-pair" && it.members["state"] == "succeeded" && it.members["nominated"] == true
                    }
                    if (pair != null) {
                        val local = report.statsMap[pair.members["localCandidateId"] as? String]?.members
                        val remote = report.statsMap[pair.members["remoteCandidateId"] as? String]?.members
                        trace.event("route", id, "${local?.get("candidateType")}/${remote?.get("candidateType")}/${local?.get("protocol")}")
                    }
                }
                val level = report.statsMap.values.filter { it.type == "inbound-rtp" }
                    .mapNotNull { (it.members["audioLevel"] as? Number)?.toFloat() }.maxOrNull() ?: 0f
                post {
                    levels = levels + (id to (level * 4f).coerceIn(0f, 1f))
                    speaking = (speaking - id) + (if (level > 0.015f) setOf(id) else emptySet())
                }
            } }
            main.postDelayed({ post { run() } }, 350)
        }
    }
    fun close() {
        if (stopped) return
        trace.event("media-closed")
        // Close capture before any other cleanup: even partial startup must not leak audio.
        captureMuted = true; muted = true; ready = false; transmitting = false
        if (::audio.isInitialized) runCatching { audio.setEnabled(false) }
        signal.room.accept(JSONObject().put("type", "mute-changed").put("participantId", signal.room.selfId).put("muted", true).put("deafened", deafened))
        stopped = true
        if (signal.onSignal === receiveSignal) signal.onSignal = null
        main.removeCallbacksAndMessages(null)
        videos = emptyMap()
        NativeSettingsStore.inputLevel = 0f
        peers.values.forEach { runCatching { it.operations.close() }; runCatching { it.pc.close() } }; peers.clear()
        captures.keys.toList().forEach { runCatching { stopCapture(it) } }
        if (::audio.isInitialized) runCatching { audio.dispose() }
        if (::audioSource.isInitialized) runCatching { audioSource.dispose() }
        if (::factory.isInitialized) runCatching { factory.dispose() }
        if (::module.isInitialized) runCatching { module.release() }
        runCatching { if (Build.VERSION.SDK_INT >= 31) {
            if (previousDevice == null || !audioManager.setCommunicationDevice(previousDevice)) audioManager.clearCommunicationDevice()
        }
        else { audioManager.stopBluetoothSco(); audioManager.isSpeakerphoneOn = previousSpeaker } }
        runCatching { audioManager.mode = previousMode }
        runCatching { audioManager.abandonAudioFocusRequest(focus) }
        // Release the root context after Compose has released the room's renderers.
        if (::egl.isInitialized) main.post { runCatching { egl.release() } }
    }
}
