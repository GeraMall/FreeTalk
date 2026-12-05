package io.freetalk.mobile

import android.content.Context
import org.json.JSONObject
import java.util.UUID

internal data class RoomCallIdentity(val roomId: String, val userId: String,
    val clientId: String = UUID.randomUUID().toString(), val sessionId: String = UUID.randomUUID().toString(),
    var joined: Boolean = false)

internal interface RoomCallIdentityStore {
    fun read(userId: String): RoomCallIdentity?
    fun save(value: RoomCallIdentity)
}

internal class MemoryRoomCallIdentityStore : RoomCallIdentityStore {
    private val values = mutableMapOf<String, RoomCallIdentity>()
    override fun read(userId: String) = values[userId]?.copy()
    override fun save(value: RoomCallIdentity) { values[value.userId] = value.copy() }
}

/** Private installation/account identity. Reuse it if a leave packet is lost; other devices have their own pair. */
internal class AndroidRoomCallIdentityStore(context: Context) : RoomCallIdentityStore {
    private val preferences = context.applicationContext.getSharedPreferences("room-call-resume", Context.MODE_PRIVATE)
    override fun read(userId: String): RoomCallIdentity? = runCatching {
        val value = JSONObject(preferences.getString("account:$userId", null) ?: return null)
        val clientId = value.getString("clientId")
        val sessionId = value.getString("sessionId")
        require(runCatching { UUID.fromString(clientId) }.isSuccess && sessionId.length in 16..128)
        require(value.getString("userId") == userId)
        RoomCallIdentity(value.getString("roomId"), userId, clientId, sessionId, value.optBoolean("joined"))
    }.getOrNull()
    override fun save(value: RoomCallIdentity) {
        val json = JSONObject().put("roomId", value.roomId).put("userId", value.userId)
            .put("clientId", value.clientId).put("sessionId", value.sessionId).put("joined", value.joined)
        // Commit before the handshake: an immediate process crash must retain the same identity.
        check(preferences.edit().putString("account:${value.userId}", json.toString()).commit()) { "Call resume state unavailable" }
    }
}
