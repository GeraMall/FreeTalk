package io.freetalk.mobile

import kotlinx.coroutines.CompletableDeferred

/** Keeps one start attempt alive until signaling accepts it, rejects it or times out. */
internal class CallStartGate {
    class Attempt internal constructor() {
        internal val completed = CompletableDeferred<Unit>()
        suspend fun await() = completed.await()
    }

    private var pending: Attempt? = null

    fun begin(activeRoom: String?): Attempt? {
        if (activeRoom != null || pending != null) return null
        return Attempt().also { pending = it }
    }

    fun current(attempt: Attempt) = pending === attempt

    fun finish(attempt: Attempt? = pending): Boolean {
        if (attempt == null || pending !== attempt) return false
        pending = null
        attempt.completed.complete(Unit)
        return true
    }
}
