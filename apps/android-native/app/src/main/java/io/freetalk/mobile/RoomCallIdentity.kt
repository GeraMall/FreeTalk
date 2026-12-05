package io.freetalk.mobile

import android.content.Context
import org.json.JSONObject
import java.util.UUID

internal data class RoomCallIdentity(val roomId: String, val userId: String,
    val clientId: String = UUID.randomUUID().toString(), val sessionId: String = UUID.randomUUID().toString(),
    var joined: Boolean = false)

internal interface RoomCallIdentityStore {
    fun read(): RoomCallIdentity?
    fun save(value: RoomCallIdentity)
    fun clear(value: RoomCallIdentity?)
}

internal class MemoryRoomCallIdentityStore : RoomCallIdentityStore {
    private var value: RoomCallIdentity? = null
    override fun read() = value?.copy()
    override fun save(value: RoomCallIdentity) { this.value = value.copy() }
    override fun clear(value: RoomCallIdentity?) {
        if (value == null || this.value?.clientId == value.clientId) this.value = null
    }
}

/** Private call resume identity, separate from login credentials; rotated on explicit leave. */
internal class AndroidRoomCallIdentityStore(context: Context) : RoomCallIdentityStore {
    private val preferences = context.applicationContext.getSharedPreferences("room-call-resume", Context.MODE_PRIVATE)
    override fun read(): RoomCallIdentity? = runCatching {
        val value = JSONObject(preferences.getString("identity", null) ?: return null)
        val clientId = value.getString("clientId")
        val sessionId = value.getString("sessionId")
        require(runCatching { UUID.fromString(clientId) }.isSuccess && sessionId.length in 16..128)
        RoomCallIdentity(value.getString("roomId"), value.getString("userId"), clientId, sessionId, value.optBoolean("joined"))
    }.getOrNull()
    override fun save(value: RoomCallIdentity) {
        val json = JSONObject().put("roomId", value.roomId).put("userId", value.userId)
            .put("clientId", value.clientId).put("sessionId", value.sessionId).put("joined", value.joined)
        // Commit before the handshake: an immediate process crash must retain the same identity.
        check(preferences.edit().putString("identity", json.toString()).commit()) { "Call resume state unavailable" }
    }
    override fun clear(value: RoomCallIdentity?) {
        if (value == null || read()?.clientId == value.clientId) preferences.edit().remove("identity").apply()
    }
}
