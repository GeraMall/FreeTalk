package io.freetalk.mobile

import org.junit.Assert.*
import org.junit.Test

class PasswordRecoveryPolicyTest {
    @Test fun synchronousAdmissionBlocksBothActionsBeforeUiRecomposition() {
        var now = 1000L
        val gate = RecoveryRequestGate(now = { now })
        assertTrue(gate.tryStart(RecoveryAction.SEND))
        assertFalse(gate.tryStart(RecoveryAction.SEND))
        assertFalse(gate.tryStart(RecoveryAction.RESET))
        gate.finish(RecoveryAction.SEND, 60)
        assertEquals(60, gate.remainingSeconds(RecoveryAction.SEND))
        assertFalse(gate.tryStart(RecoveryAction.SEND))
        assertTrue(gate.tryStart(RecoveryAction.RESET))
        gate.finish(RecoveryAction.RESET)
        now += 59_001
        assertEquals(1, gate.remainingSeconds(RecoveryAction.SEND))
        now += 999
        assertTrue(gate.tryStart(RecoveryAction.SEND))
    }

    @Test fun serverCooldownsSurviveRecreationAndDoNotBlockTheOtherAction() {
        var now = 5000L
        val gate = RecoveryRequestGate(now = { now })
        assertTrue(gate.tryStart(RecoveryAction.SEND))
        gate.finish(RecoveryAction.SEND, 3600)
        assertTrue(gate.tryStart(RecoveryAction.RESET))
        gate.finish(RecoveryAction.RESET, 900)
        now += 1000
        val restored = RecoveryRequestGate(gate.deadline(RecoveryAction.SEND), gate.deadline(RecoveryAction.RESET), now = { now })
        assertEquals(3599, restored.remainingSeconds(RecoveryAction.SEND))
        assertEquals(899, restored.remainingSeconds(RecoveryAction.RESET))
        assertFalse(restored.tryStart(RecoveryAction.SEND))
        now += 899_000
        assertTrue(restored.tryStart(RecoveryAction.RESET))
        assertFalse(restored.tryStart(RecoveryAction.SEND))
    }

    @Test fun ordinaryFailuresReleaseAdmissionWithoutInventingACooldown() {
        val gate = RecoveryRequestGate(now = { 1000L })
        assertTrue(gate.tryStart(RecoveryAction.SEND))
        gate.finish(RecoveryAction.SEND)
        assertEquals(0, gate.remainingSeconds(RecoveryAction.SEND))
        assertTrue(gate.tryStart(RecoveryAction.SEND))
    }

    @Test fun codeNormalizationPreservesLeadingZeroAndAcceptsMobileUnicodeDigits() {
        assertEquals("001234", normalizedRecoveryCode(" 00 12-34\n"))
        assertEquals("001234", normalizedRecoveryCode("００１２３４"))
        assertEquals("001234", normalizedRecoveryCode("٠٠١٢٣٤"))
        assertEquals("001234", normalizedRecoveryCode("۰۰۱۲۳۴"))
        assertEquals("123456", normalizedRecoveryCode("123456789"))
    }

    @Test fun retryAfterPrefersTheServerHeaderAndSupportsHttpDatesAndBodyFallback() {
        assertEquals(120, recoveryRetryAfter(" 120 ", 30))
        assertEquals(90, recoveryRetryAfter(null, "90"))
        assertEquals(45, recoveryRetryAfter("not a date", 45))
        assertEquals(1, recoveryRetryAfter("0", null))
        assertEquals(86_400, recoveryRetryAfter("999999999", null))
        assertNull(recoveryRetryAfter("-2", null))
        assertNull(recoveryRetryAfter(null, 0.5))
        assertEquals(120, recoveryRetryAfter("Thu, 01 Jan 1970 00:02:00 GMT", 30, nowMillis = 0))
    }
}
