package io.freetalk.mobile

import org.junit.Assert.*
import org.junit.Test

class AccountPresenceTest {
    private fun snapshot(status: String = "offline") = AccountData(
        listOf(ChatSummary("chat", "direct", null,
            listOf(ChatMember("friend", "Friend", null, presence = status)), null, null, null)),
        listOf(FriendSummary("friend", "friend", "Friend", null, status)), emptyList(), emptyList(), emptyList(),
    )

    @Test fun realtimeStatusSurvivesAnOlderInFlightHttpSnapshot() {
        val presence = AccountPresence()
        presence.update("friend", "online")
        val resolved = presence.snapshot(snapshot())
        assertEquals("online", resolved.chats.single().members.single().presence)
        assertEquals("online", resolved.friends.single().presence)
        assertEquals("online", presence.chat(snapshot().chats.single()).members.single().presence)
    }

    @Test fun offlineAndInvisibleNeverBecomeInferredOnline() {
        val presence = AccountPresence()
        presence.update("friend", "offline")
        assertEquals("offline", presence.snapshot(snapshot("online")).friends.single().presence)
        presence.update("friend", "invisible")
        assertEquals("offline", presence.snapshot(snapshot("online")).chats.single().members.single().presence)
        assertEquals("offline", normalizePresence("unknown"))
    }

    @Test fun reconnectDiscardsPreviousConnectionOverrides() {
        val presence = AccountPresence()
        presence.update("friend", "online")
        presence.reconnected()
        assertEquals("offline", presence.snapshot(snapshot()).friends.single().presence)
        presence.update("friend", "dnd")
        assertEquals("dnd", presence.snapshot(snapshot()).friends.single().presence)
        presence.update("friend", "away")
        assertEquals("away", presence.snapshot(snapshot()).friends.single().presence)
    }
}
