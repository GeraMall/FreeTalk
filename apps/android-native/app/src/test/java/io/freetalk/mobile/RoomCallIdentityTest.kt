package io.freetalk.mobile

import org.junit.Assert.*
import org.junit.Test

class RoomCallIdentityTest {
    @Test fun eachAccountRetainsItsOwnPairAndOtherInstallationsAreIndependent() {
        val store = MemoryRoomCallIdentityStore()
        val first = RoomCallIdentity("ROOMONE", "one")
        val second = RoomCallIdentity("ROOMTWO", "two")
        store.save(first); store.save(second)
        assertEquals(first.clientId, store.read("one")!!.clientId)
        assertEquals(first.sessionId, store.read("one")!!.sessionId)
        assertEquals(second.clientId, store.read("two")!!.clientId)
        assertNotEquals(first.clientId, RoomCallIdentity("ROOMONE", "one").clientId)
        assertNull(MemoryRoomCallIdentityStore().read("one"))
    }
}
