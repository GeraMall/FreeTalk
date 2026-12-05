package io.freetalk.mobile

import android.Manifest
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.platform.app.InstrumentationRegistry
import okhttp3.Request
import okhttp3.WebSocket
import okio.ByteString
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.webrtc.AudioTrack
import org.webrtc.PeerConnection
import org.webrtc.audio.JavaAudioDeviceModule
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.atomic.AtomicLong

/** Local WebRTC peers only: no account, server, email, or human microphone input is required. */
class NativeCallRecoveryTest {
    @get:Rule val compose = createAndroidComposeRule<DesignPreviewActivity>()
    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val ids = listOf("11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333")
    private fun joined(self: String) = JSONObject().put("type", "joined-room").put("selfId", self)
        .put("participants", org.json.JSONArray(ids.map { JSONObject().put("id", it).put("name", "Fixture").put("muted", true) }))
    private fun ice() = JSONObject("""{"type":"ice-config","iceServers":[{"urls":["stun:127.0.0.1:9"]}]}""")
    private fun track(engine: NativeCallMedia) = NativeCallMedia::class.java.getDeclaredField("audio").apply { isAccessible = true }.get(engine) as AudioTrack
    private fun callback(engine: NativeCallMedia): JavaAudioDeviceModule.AudioBufferCallback {
        val module = NativeCallMedia::class.java.getDeclaredField("module").apply { isAccessible = true }.get(engine)
        val input = module.javaClass.getDeclaredField("audioInput").get(module)
        return input.javaClass.getDeclaredField("audioBufferCallback").apply { isAccessible = true }.get(input) as JavaAudioDeviceModule.AudioBufferCallback
    }
    private fun pcmPasses(callback: JavaAudioDeviceModule.AudioBufferCallback): Boolean {
        val pcm = ByteBuffer.allocateDirect(960).order(ByteOrder.LITTLE_ENDIAN)
        for (index in 0 until pcm.capacity() step 2) pcm.putShort(index, 12000.toShort())
        callback.onBuffer(pcm, 1, 1, 48000, pcm.capacity(), 0)
        return (0 until pcm.capacity() step 2).any { pcm.getShort(it) != 0.toShort() }
    }
    private fun packets(engine: NativeCallMedia): Pair<Long, Long> {
        val sent = AtomicLong(); val received = AtomicLong()
        var completed: CountDownLatch? = null
        instrumentation.runOnMainSync {
            val peers = NativeCallMedia::class.java.getDeclaredField("peers").apply { isAccessible = true }.get(engine) as Map<*, *>
            completed = CountDownLatch(peers.size)
            peers.values.forEach { peer ->
                val pc = peer!!.javaClass.getDeclaredField("pc").apply { isAccessible = true }.get(peer) as PeerConnection
                pc.getStats { report ->
                    report.statsMap.values.forEach { stat ->
                        if (stat.type == "outbound-rtp") sent.addAndGet((stat.members["packetsSent"] as? Number)?.toLong() ?: 0)
                        if (stat.type == "inbound-rtp") received.addAndGet((stat.members["packetsReceived"] as? Number)?.toLong() ?: 0)
                    }
                    completed!!.countDown()
                }
            }
        }
        assertTrue("Stats callback did not complete", completed!!.await(5, TimeUnit.SECONDS))
        return sent.get() to received.get()
    }
    private fun start(action: () -> Unit) {
        val completed = CountDownLatch(1)
        val failure = AtomicReference<Throwable?>()
        instrumentation.runOnMainSync {
            CallService.afterStart = {
                try { action() } catch (error: Throwable) { failure.set(error) }
                finally { completed.countDown() }
            }
            compose.activity.startForegroundService(Intent(compose.activity, CallService::class.java)
                .putExtra("types", ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE))
        }
        assertTrue("Foreground service did not start", completed.await(15, TimeUnit.SECONDS))
        failure.get()?.let { throw AssertionError("Native fixture failed", it) }
    }
    private fun stop(signals: List<RoomSignaling>, engines: List<NativeCallMedia>) {
        instrumentation.runOnMainSync {
            engines.forEach { it.close() }; signals.forEach { it.dispose() }
            CallService.afterStart = null
            compose.activity.stopService(Intent(compose.activity, CallService::class.java))
        }
    }

    @Test fun failedPartialStartupClosesMicrophoneAndCanRetry() {
        val context = compose.activity
        instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.RECORD_AUDIO)
        val signal = RoomSignaling {}
        val mode = context.getSystemService(AudioManager::class.java).mode
        var engine: NativeCallMedia? = null
        try {
            start {
                signal.room.accept(joined(ids[0]))
                // Creates a peer and its microphone sender, then fails parsing the description.
                signal.pendingSignals.add(JSONObject().put("type", "offer").put("from", ids[1]))
                assertThrows(org.json.JSONException::class.java) { NativeCallMedia(context.applicationContext, signal) }
                assertNull("Failed constructor retained its signaling callback", signal.onSignal)
                assertTrue("Failed constructor retained poisoned pending messages", signal.pendingSignals.isEmpty())
                assertTrue(signal.room.peers.first { it.id == ids[0] }.muted)
                assertEquals("Failed constructor did not restore audio mode", mode, context.getSystemService(AudioManager::class.java).mode)
                engine = NativeCallMedia(context.applicationContext, signal)
                assertTrue(engine!!.ready)
                engine!!.changeMuted(true)
                assertFalse(track(engine!!).enabled())
                assertFalse("Muted capture leaked PCM", pcmPasses(callback(engine!!)))
            }
        } finally { stop(listOf(signal), listOfNotNull(engine)) }
    }

    @Test fun threePeersAcceptRepeatedIceAndMuteTheActualTrackAndPcm() {
        val context = compose.activity
        val saved = NativeSettingsStore.snapshot()
        instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.RECORD_AUDIO)
        val signals = ids.map { RoomSignaling {} }
        val engines = mutableListOf<NativeCallMedia>()
        val main = Handler(Looper.getMainLooper())
        try {
            start {
                NativeSettingsStore.save(context, JSONObject().put("transmissionMode", "continuous"))
                signals.forEachIndexed { index, source ->
                    source.room.accept(joined(ids[index]))
                    val socket = object : WebSocket {
                        override fun request() = Request.Builder().url("http://127.0.0.1/").build()
                        override fun queueSize() = 0L
                        override fun send(text: String): Boolean {
                            val message = JSONObject(text).put("from", ids[index])
                            signals.forEachIndexed { targetIndex, target ->
                                if (targetIndex != index && (message.optString("to").isBlank() || message.optString("to") == ids[targetIndex])) main.post {
                                    target.room.accept(message)
                                    target.onSignal?.invoke(message) ?: target.pendingSignals.add(message)
                                }
                            }
                            return true
                        }
                        override fun send(bytes: ByteString) = false
                        override fun close(code: Int, reason: String?) = true
                        override fun cancel() {}
                    }
                    RoomSignaling::class.java.getDeclaredField("socket").apply { isAccessible = true }.set(source, socket)
                    source.pendingSignals.add(ice()); source.pendingSignals.add(ice())
                }
                signals.forEach { engines.add(NativeCallMedia(context.applicationContext, it)) }
                engines.forEach { it.changeMuted(false) }
            }
            compose.waitUntil(35_000) { engines.all { it.connections.values.count { status -> status == "Подключён" } == 2 } }
            val deadline = android.os.SystemClock.elapsedRealtime() + 12_000
            while (engines.any { packets(it).let { p -> p.first == 0L || p.second == 0L } } && android.os.SystemClock.elapsedRealtime() < deadline) Thread.sleep(100)
            engines.forEach { engine -> assertTrue("Connected peer did not exchange real audio RTP", packets(engine).let { it.first > 0 && it.second > 0 }) }
            instrumentation.runOnMainSync {
                engines.forEachIndexed { index, engine ->
                    assertTrue(engine.ready)
                    engine.changeMuted(false)
                    assertTrue(track(engine).enabled())
                    assertTrue("Positive control did not pass PCM", pcmPasses(callback(engine)))
                    engine.changeMuted(true)
                    assertTrue(engine.muted)
                    assertTrue(signals[index].room.peers.first { it.id == ids[index] }.muted)
                    assertFalse("Toolbar mute must disable the real WebRTC track", track(engine).enabled())
                    assertFalse("Muted callback must zero PCM before WebRTC", pcmPasses(callback(engine)))
                    engine.changeMuted(false)
                    assertTrue(track(engine).enabled())
                    engine.changeDeafened(true)
                    assertFalse(track(engine).enabled())
                    assertFalse(pcmPasses(callback(engine)))
                    engine.changeDeafened(false)
                    assertTrue(track(engine).enabled())
                }
            }
            // A late malformed signal must fail closed instead of crashing the app thread.
            instrumentation.runOnMainSync { signals[0].onSignal!!.invoke(JSONObject().put("type", "offer").put("from", ids[1])) }
            compose.waitUntil(5_000) { !engines[0].ready }
            instrumentation.runOnMainSync {
                assertTrue(engines[0].muted)
                assertNull(signals[0].onSignal)
                assertFalse("Closed capture callback must remain silent", pcmPasses(callback(engines[0])))
            }
        } finally {
            stop(signals, engines)
            instrumentation.runOnMainSync { NativeSettingsStore.reset(context); NativeSettingsStore.save(context, saved) }
        }
    }
}
