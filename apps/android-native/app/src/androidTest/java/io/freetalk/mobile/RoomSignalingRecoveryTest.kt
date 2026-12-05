package io.freetalk.mobile

import androidx.test.platform.app.InstrumentationRegistry
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.IOException
import java.util.concurrent.CopyOnWriteArrayList

/** Deterministic transport callbacks; no network requests or production identities. */
class RoomSignalingRecoveryTest {
    private class Transport : WebSocket.Factory {
        val sockets = mutableListOf<Socket>()
        override fun newWebSocket(request: Request, listener: WebSocketListener) = Socket(request, listener).also(sockets::add)
    }
    private class Socket(private val request: Request, val listener: WebSocketListener) : WebSocket {
        val sent = CopyOnWriteArrayList<JSONObject>()
        var closed = false
        override fun request() = request
        override fun queueSize() = 0L
        override fun send(text: String): Boolean { sent.add(JSONObject(text)); return true }
        override fun send(bytes: ByteString) = false
        override fun close(code: Int, reason: String?): Boolean { closed = true; return true }
        override fun cancel() { closed = true }
        fun open() = listener.onOpen(this, Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(101).message("Fixture").build())
        fun message(value: JSONObject) = listener.onMessage(this, value.toString())
        fun fail() = listener.onFailure(this, IOException("Local fixture disconnect"), null)
        fun handshake() = sent.first { it.optString("type") in setOf("join-room", "create-room") }
    }
    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val user = SignedInUser("11111111-1111-4111-8111-111111111111", "fixture", "Fixture")
    private val code = "ABCDEFGHJKLM"
    private val endpoints = ServerEndpoints(listOf("http://127.0.0.1/api"))
    private fun main(action: () -> Unit) { instrumentation.runOnMainSync(action); instrumentation.waitForIdleSync() }
    private fun joined(id: String) = JSONObject().put("type", "joined-room").put("selfId", id)
        .put("participants", org.json.JSONArray().put(JSONObject().put("id", id).put("name", "Fixture")))

    @Test fun repeatedPendingJoinAndLateOpenCannotCreateAnotherParticipant() {
        val transport = Transport()
        val signal = RoomSignaling(transport, endpoints) {}
        try {
            main { repeat(5) { signal.join(code, user, "fixture-token") } }
            assertEquals("One pending logical join must create one transport", 1, transport.sockets.size)
            val obsolete = transport.sockets.single()
            main { signal.close(); signal.join(code, user, "fixture-token") }
            val current = transport.sockets.last()
            obsolete.open(); current.open(); instrumentation.waitForIdleSync()
            assertTrue("A cancelled connection sent a late join", obsolete.sent.none { it.optString("type") == "join-room" })
            assertEquals(1, current.sent.count { it.optString("type") == "join-room" })
            obsolete.message(joined("old")); current.message(joined("current")); instrumentation.waitForIdleSync()
            obsolete.message(joined("obsolete-late")); obsolete.fail(); instrumentation.waitForIdleSync()
            assertEquals("current", signal.room.selfId)
            assertEquals(listOf("current"), signal.room.peers.map { it.id })
        } finally { main { signal.dispose() } }
    }

    @Test fun fiveTransportReconnectsRetainOneLogicalIdentityAndJoinExistingRoom() {
        val transport = Transport()
        val signal = RoomSignaling(transport, endpoints) {}
        val active = mutableMapOf<String, String>()
        var initial: JSONObject? = null
        try {
            repeat(5) { cycle ->
                main { signal.create(code, user, "fixture-token") }
                val socket = transport.sockets.last()
                socket.open(); instrumentation.waitForIdleSync()
                val join = socket.handshake()
                if (cycle == 0) initial = join
                assertEquals(if (cycle == 0) "create-room" else "join-room", join.getString("type"))
                assertEquals(initial!!.getString("clientId"), join.getString("clientId"))
                assertEquals(initial!!.getString("sessionId"), join.getString("sessionId"))
                active[join.getString("clientId")] = join.getString("sessionId")
                assertEquals("Retries must replace, never duplicate, this client", 1, active.size)
                socket.message(joined(join.getString("clientId"))); instrumentation.waitForIdleSync()
                socket.fail(); instrumentation.waitForIdleSync()
            }
            main { signal.close(); signal.join(code, user, "fixture-token") }
            transport.sockets.last().open(); instrumentation.waitForIdleSync()
            val nextCall = transport.sockets.last().handshake()
            assertEquals("A lost explicit-leave packet must not duplicate a quick rejoin", initial!!.getString("clientId"), nextCall.getString("clientId"))
            assertEquals(initial!!.getString("sessionId"), nextCall.getString("sessionId"))
            val otherDeviceTransport = Transport()
            val otherDevice = RoomSignaling(otherDeviceTransport, endpoints) {}
            try {
                main { otherDevice.join(code, user, "fixture-token") }
                otherDeviceTransport.sockets.last().open(); instrumentation.waitForIdleSync()
                assertNotEquals(nextCall.getString("clientId"), otherDeviceTransport.sockets.last().handshake().getString("clientId"))
            } finally { main { otherDevice.dispose() } }
        } finally { main { signal.dispose() } }
    }

    @Test fun aFreshProcessResumesTheSameCallButAnotherAccountGetsANewIdentity() {
        val store = MemoryRoomCallIdentityStore()
        val before = Transport()
        val first = RoomSignaling(before, endpoints, store) {}
        val after = Transport()
        val restored = RoomSignaling(after, endpoints, store) {}
        try {
            main { first.join(code, user, "fixture-token") }
            before.sockets.last().open(); instrumentation.waitForIdleSync()
            val original = before.sockets.last().handshake()
            before.sockets.last().message(joined(original.getString("clientId"))); instrumentation.waitForIdleSync()
            before.sockets.last().fail(); instrumentation.waitForIdleSync()
            // New signaling object models an OS process restart, without an explicit user leave.
            main { restored.join(code, user, "fixture-token") }
            after.sockets.last().open(); instrumentation.waitForIdleSync()
            assertEquals(original.getString("clientId"), after.sockets.last().handshake().getString("clientId"))
            assertEquals(original.getString("sessionId"), after.sockets.last().handshake().getString("sessionId"))
            after.sockets.last().fail(); instrumentation.waitForIdleSync()
            main { restored.join(code, user.copy(id = "another-account"), "other-fixture-token") }
            after.sockets.last().open(); instrumentation.waitForIdleSync()
            assertNotEquals(original.getString("clientId"), after.sockets.last().handshake().getString("clientId"))
            after.sockets.last().fail(); instrumentation.waitForIdleSync()
            main { restored.join(code, user, "fixture-token") }
            after.sockets.last().open(); instrumentation.waitForIdleSync()
            assertEquals("Returning to the same account must reclaim its own identity", original.getString("clientId"), after.sockets.last().handshake().getString("clientId"))
        } finally { main { first.dispose(); restored.dispose() } }
    }

    @Test fun aLostCreateFrameCanRecoverOnceButOrdinaryJoinNeverCreatesARoom() {
        val transport = Transport()
        val signal = RoomSignaling(transport, endpoints) {}
        val missing = JSONObject().put("type", "error").put("code", "ROOM_NOT_FOUND").put("message", "Комната не найдена")
        try {
            main { signal.create(code, user, "fixture-token") }
            transport.sockets.last().open(); instrumentation.waitForIdleSync()
            val original = transport.sockets.last().handshake()
            // Model a dropped create frame: transport opened, but server never created the room.
            transport.sockets.last().fail(); instrumentation.waitForIdleSync()
            main { signal.create(code, user, "fixture-token") }
            val retry = transport.sockets.last()
            retry.open(); instrumentation.waitForIdleSync()
            assertEquals("join-room", retry.handshake().getString("type"))
            retry.message(missing); instrumentation.waitForIdleSync()
            val handshakes = retry.sent.filter { it.optString("type") in setOf("create-room", "join-room") }
            assertEquals(listOf("join-room", "create-room"), handshakes.map { it.getString("type") })
            assertTrue(handshakes.all { it.getString("clientId") == original.getString("clientId") && it.getString("sessionId") == original.getString("sessionId") })
            retry.message(missing); instrumentation.waitForIdleSync()
            assertEquals("Recovery must be bounded", 2, retry.sent.count { it.optString("type") in setOf("create-room", "join-room") })
            main { signal.join(code, user, "fixture-token") }
            val plain = transport.sockets.last()
            plain.open(); instrumentation.waitForIdleSync()
            plain.message(missing); instrumentation.waitForIdleSync()
            assertTrue("Ordinary join must never create a room", plain.sent.none { it.optString("type") == "create-room" })
        } finally { main { signal.dispose() } }
    }
}
