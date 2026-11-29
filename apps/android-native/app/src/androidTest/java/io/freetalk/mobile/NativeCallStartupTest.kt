package io.freetalk.mobile

import android.Manifest
import android.content.Intent
import android.content.pm.ServiceInfo
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.ConcurrentHashMap
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import okhttp3.Request
import okhttp3.WebSocket
import okio.ByteString

/** Real foreground service + WebRTC factory/peer startup, without production accounts. */
class NativeCallStartupTest {
    @get:Rule val compose = createAndroidComposeRule<DesignPreviewActivity>()

    @Test fun twoNativeParticipantsCompleteAudioNegotiation() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = compose.activity
        val savedSettings = NativeSettingsStore.snapshot()
        instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.RECORD_AUDIO)
        val a = "11111111-1111-4111-8111-111111111111"
        val b = "22222222-2222-4222-8222-222222222222"
        val left = RoomSignaling {}
        val right = RoomSignaling {}
        val main = Handler(Looper.getMainLooper())
        val counts = ConcurrentHashMap<String, Int>()
        fun wire(source: RoomSignaling, from: String, target: RoomSignaling) {
            val socket = object : WebSocket {
                override fun request() = Request.Builder().url("http://127.0.0.1/").build()
                override fun queueSize() = 0L
                override fun send(text: String): Boolean {
                    val message = JSONObject(text).put("from", from)
                    counts.merge(message.optString("type"), 1, Int::plus)
                    main.post {
                        target.onSignal?.invoke(message) ?: target.pendingSignals.add(message)
                    }
                    return true
                }
                override fun send(bytes: ByteString) = false
                override fun close(code: Int, reason: String?) = true
                override fun cancel() {}
            }
            RoomSignaling::class.java.getDeclaredField("socket").apply { isAccessible = true }.set(source, socket)
        }
        val engines = AtomicReference<List<NativeCallMedia>>(emptyList())
        val failure = AtomicReference<Throwable?>()
        val started = CountDownLatch(1)
        instrumentation.runOnMainSync {
            for ((signal, self) in listOf(left to a, right to b)) {
                signal.room.accept(JSONObject("""{"type":"joined-room","selfId":"$self","participants":[{"id":"$a","name":"Left"},{"id":"$b","name":"Right"}]}"""))
            }
            wire(left, a, right); wire(right, b, left)
            CallService.afterStart = {
                try {
                    val first = NativeCallMedia(context.applicationContext, left)
                    engines.set(listOf(first))
                    engines.set(listOf(first, NativeCallMedia(context.applicationContext, right)))
                } catch (error: Throwable) { failure.set(error) }
                finally { started.countDown() }
            }
            context.startForegroundService(Intent(context, CallService::class.java).putExtra("types", ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE))
        }
        try {
            assertTrue(started.await(15, TimeUnit.SECONDS))
            failure.get()?.let { throw AssertionError("Native media startup failed", it) }
            val pair = engines.get()
            val deadline = System.currentTimeMillis() + 30_000
            while (System.currentTimeMillis() < deadline &&
                !(pair[0].connections[b] == "Подключён" && pair[1].connections[a] == "Подключён")) Thread.sleep(100)
            assertTrue("No connected audio pair: left=${pair[0].connections}/${pair[0].error}; right=${pair[1].connections}/${pair[1].error}; messages=$counts",
                pair[0].connections[b] == "Подключён" && pair[1].connections[a] == "Подключён")
            // A closed soft gate must keep recording, and live processing changes must keep the peers connected.
            val before = pair.map { it.microphoneFrames }
            instrumentation.runOnMainSync {
                NativeSettingsStore.save(context, JSONObject().put("transmissionMode", "push-to-talk").put("echoCancellation", false).put("noiseSuppression", false))
                pair.forEach { it.applySettings(); it.changeMuted(false) }
            }
            // Require sustained capture from each engine without assuming the emulator's callback rate.
            val captureDeadline = SystemClock.elapsedRealtime() + 10_000L
            while (SystemClock.elapsedRealtime() < captureDeadline &&
                pair.indices.any { pair[it].microphoneFrames <= before[it] + 20 }) {
                Thread.sleep(100L)
            }
            pair.forEachIndexed { index, engine -> assertTrue("Capture stopped behind PTT: index=$index before=${before[index]} after=${engine.microphoneFrames} muted=${engine.muted} error=${engine.error}", engine.microphoneFrames > before[index] + 20) }
            instrumentation.runOnMainSync {
                NativeSettingsStore.save(context, JSONObject().put("transmissionMode", "voice-activation").put("echoCancellation", true).put("noiseSuppression", true))
                pair.forEach { it.applySettings() }
            }
            Thread.sleep(1000)
            assertTrue(pair[0].connections[b] == "Подключён" && pair[1].connections[a] == "Подключён")
            if (context.packageManager.hasSystemFeature(android.content.pm.PackageManager.FEATURE_CAMERA_ANY)) {
                instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.CAMERA)
                val cameraService = CountDownLatch(1)
                instrumentation.runOnMainSync {
                    CallService.afterStart = { cameraService.countDown() }
                    context.startForegroundService(Intent(context, CallService::class.java).putExtra("types",
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA))
                }
                assertTrue("Camera foreground service did not start", cameraService.await(15, TimeUnit.SECONDS))
                var initialBinding: Any? = null
                var initialReceiver: org.webrtc.VideoTrack? = null
                repeat(3) { cycle ->
                    compose.runOnIdle { pair[0].startCamera() }
                    compose.waitUntil(15_000) { compose.runOnIdle { pair[1].videos.containsKey("$a:camera") } }
                    val received = compose.runOnIdle { checkNotNull(pair[1].videos["$a:camera"]) }
                    // Never call pc.transceivers here: libwebrtc replaces/disposes wrappers
                    // on that getter, invalidating the binding held by the production engine.
                    compose.runOnIdle {
                        val peers = NativeCallMedia::class.java.getDeclaredField("peers").apply { isAccessible = true }.get(pair[0]) as Map<*, *>
                        val peer = checkNotNull(peers[b])
                        val senders = peer.javaClass.getDeclaredField("senders").apply { isAccessible = true }.get(peer) as Map<*, *>
                        val binding = checkNotNull(senders["camera"])
                        val pc = peer.javaClass.getDeclaredField("pc").apply { isAccessible = true }.get(peer) as org.webrtc.PeerConnection
                        assertEquals("Camera toggles must not accumulate video m-lines", 1,
                            pc.localDescription.description.lineSequence().count { it.startsWith("m=video ") })
                        if (cycle == 0) { initialBinding = binding; initialReceiver = received }
                        else {
                            assertSame("Camera restart must retain its sender/transceiver", initialBinding, binding)
                            assertSame("Camera restart must reuse the negotiated receiver", initialReceiver, received)
                        }
                    }
                    val frames = CountDownLatch(5)
                    val geometry = AtomicReference(0 to 0)
                    val sink = org.webrtc.VideoSink { frame ->
                        geometry.set(frame.rotatedWidth to frame.rotatedHeight)
                        frames.countDown()
                    }
                    compose.runOnIdle { received.addSink(sink) }
                    try {
                        assertTrue("Remote peer did not decode camera frames on cycle $cycle", frames.await(12, TimeUnit.SECONDS))
                        // Rate control can start at 180p before raising resolution. This checks
                        // sustained real decoding and lifecycle, not bandwidth-dependent quality.
                        assertTrue("Remote decoded geometry is invalid: ${geometry.get()}", geometry.get().let { it.first >= 160 && it.second >= 160 })
                        android.util.Log.i("TRLKA_MEDIA_TEST", "remoteCameraCycle=$cycle decoded=${geometry.get()}")
                        if (cycle == 1 && android.hardware.camera2.CameraManager::class.java.let { context.getSystemService(it).cameraIdList.size > 1 }) {
                            val afterSwitch = CountDownLatch(10)
                            val switchedSink = org.webrtc.VideoSink { afterSwitch.countDown() }
                            compose.runOnIdle { pair[0].switchCamera(); received.addSink(switchedSink) }
                            try {
                                assertTrue("Remote video stopped after switching camera", afterSwitch.await(12, TimeUnit.SECONDS))
                                compose.runOnIdle { assertTrue(pair[0].error, pair[0].error.isEmpty()) }
                            } finally { compose.runOnIdle { received.removeSink(switchedSink) } }
                        }
                    } finally { compose.runOnIdle { received.removeSink(sink) } }
                    compose.runOnIdle { pair[0].stopCapture("camera") }
                    compose.waitUntil(10_000) { compose.runOnIdle { !pair[1].videos.containsKey("$a:camera") } }
                    assertTrue("Camera toggle interrupted audio", pair[0].connections[b] == "Подключён" && pair[1].connections[a] == "Подключён")
                }
            }
        } finally {
            instrumentation.runOnMainSync {
                engines.get().forEach { it.close() }
                left.dispose(); right.dispose()
                CallService.afterStart = null
                context.stopService(Intent(context, CallService::class.java))
                NativeSettingsStore.reset(context); NativeSettingsStore.save(context, savedSettings)
            }
            instrumentation.waitForIdleSync()
        }
    }

    @Test fun microphoneCallCanStartCloseAndStartAgainWithoutBluetoothPermission() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = compose.activity
        instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.RECORD_AUDIO)
        repeat(3) {
            val completed = CountDownLatch(1)
            val failure = AtomicReference<Throwable?>()
            val engine = AtomicReference<NativeCallMedia?>()
            val signal = RoomSignaling {}
            instrumentation.runOnMainSync {
                signal.room.accept(JSONObject("""{"type":"joined-room","selfId":"11111111-1111-4111-8111-111111111111","participants":[{"id":"11111111-1111-4111-8111-111111111111","name":"Local"},{"id":"22222222-2222-4222-8222-222222222222","name":"Remote"}]}"""))
                CallService.afterStart = {
                    try { engine.set(NativeCallMedia(context.applicationContext, signal)) }
                    catch (error: Throwable) { failure.set(error) }
                    finally { completed.countDown() }
                }
                context.startForegroundService(Intent(context, CallService::class.java).putExtra("types", ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE))
            }
            try {
                assertTrue("Call service did not start", completed.await(15, TimeUnit.SECONDS))
                failure.get()?.let { throw AssertionError("Native media startup failed", it) }
                assertNotNull("Missing native call engine", engine.get())
                instrumentation.runOnMainSync {
                    engine.get()!!.changeMuted(true)
                    engine.get()!!.changeMuted(false)
                }
                Thread.sleep(750)
            } finally {
                instrumentation.runOnMainSync {
                    engine.get()?.close()
                    signal.dispose()
                    CallService.afterStart = null
                    context.stopService(Intent(context, CallService::class.java))
                }
                instrumentation.waitForIdleSync()
            }
        }
    }
}
