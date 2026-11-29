package io.freetalk.mobile

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class CallStartGateTest {
    @Test fun repeatedTapWaitsForSignalingInsteadOfCreatingAnotherRoom() = runBlocking {
        val gate = CallStartGate()
        val first = checkNotNull(gate.begin(null))
        val pending = async { first.await() }
        assertNull(gate.begin(null))
        assertTrue(gate.current(first))
        assertTrue(gate.finish(first))
        pending.await()
        assertFalse(gate.current(first))
        assertNotNull(gate.begin(null))
    }

    @Test fun existingCallCannotBeReplacedByAnotherStart() {
        val gate = CallStartGate()
        assertNull(gate.begin("ABCDEFGHJKLM"))
        assertNotNull(gate.begin(null))
    }

    @Test fun staleTimeoutCannotCloseNewAttempt() {
        val gate = CallStartGate()
        val old = checkNotNull(gate.begin(null))
        assertTrue(gate.finish(old))
        val next = checkNotNull(gate.begin(null))
        assertFalse(gate.finish(old))
        assertTrue(gate.current(next))
        assertTrue(gate.finish(next))
    }

    @Test fun failureAndCancellationReleaseTheGate() = runBlocking {
        val gate = CallStartGate()
        val attempt = checkNotNull(gate.begin(null))
        try { throw CancellationException("left account") }
        catch (_: CancellationException) { gate.finish(attempt) }
        attempt.await()
        assertNotNull(gate.begin(null))
        assertTrue(gate.finish())
        assertFalse(gate.finish())
    }
}
