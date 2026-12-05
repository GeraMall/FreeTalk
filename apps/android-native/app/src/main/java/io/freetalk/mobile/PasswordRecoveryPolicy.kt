package io.freetalk.mobile

import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter

internal enum class RecoveryAction { SEND, RESET }

/** Synchronous admission runs before launching a coroutine or waiting for recomposition. */
internal class RecoveryRequestGate(
    sendBlockedUntil: Long = 0,
    resetBlockedUntil: Long = 0,
    private val now: () -> Long = { System.nanoTime() / 1_000_000 },
) {
    private var active: RecoveryAction? = null
    private val blockedUntil = longArrayOf(sendBlockedUntil, resetBlockedUntil)

    @Synchronized fun deadline(action: RecoveryAction): Long = blockedUntil[action.ordinal]

    @Synchronized fun remainingSeconds(action: RecoveryAction): Int =
        ((blockedUntil[action.ordinal] - now()).coerceAtLeast(0) + 999).div(1000).toInt()

    @Synchronized fun tryStart(action: RecoveryAction): Boolean {
        if (active != null || remainingSeconds(action) > 0) return false
        active = action
        return true
    }

    @Synchronized fun finish(action: RecoveryAction, waitSeconds: Int = 0) {
        if (active != action) return
        if (waitSeconds > 0) blockedUntil[action.ordinal] =
            maxOf(blockedUntil[action.ordinal], now() + waitSeconds.coerceAtMost(86_400) * 1000L)
        active = null
    }
}

internal fun normalizedRecoveryCode(value: String): String = buildString {
    for (letter in value) {
        val digit = Character.digit(letter, 10)
        if (digit in 0..9) append(('0'.code + digit).toChar())
        if (length == 6) break
    }
}

/** Retry-After is seconds or an HTTP date; structured seconds are a fallback only. */
internal fun recoveryRetryAfter(header: String?, bodySeconds: Any?, nowMillis: Long = System.currentTimeMillis()): Int? {
    fun seconds(value: Any?): Int? {
        val number = when (value) {
            is Number -> value.toDouble().takeIf { it.isFinite() && it % 1.0 == 0.0 }?.toLong()
            is String -> value.trim().toLongOrNull()
            else -> null
        } ?: return null
        return number.takeIf { it >= 0 }?.coerceIn(1, 86_400)?.toInt()
    }
    seconds(header)?.let { return it }
    if (!header.isNullOrBlank()) runCatching {
        val date = ZonedDateTime.parse(header, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant().toEpochMilli()
        seconds(((date - nowMillis).coerceAtLeast(0) + 999) / 1000)
    }.getOrNull()?.let { return it }
    return seconds(bodySeconds)
}
