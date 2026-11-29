package io.freetalk.mobile

import org.junit.Assert.*
import org.junit.Test

class CallPresentationTest {
    private val self = RoomPeer("local", "Alex", null, false, false)
    private val remote = RoomPeer("remote", "Max", null, false, false)
    private val peers = listOf(self, remote)
    private fun resolve(videos: Set<String>, focus: CallFocus? = null, people: List<RoomPeer> = peers, direct: Boolean = true) =
        CallPresentation.resolve(people, self.id, videos, focus, direct)

    @Test fun directCallAutomaticallyShowsRemoteCameraAndAllowsLocalSwap() {
        val videos = setOf("self:camera", "remote:camera")
        assertEquals(CallFocus(remote.id), resolve(videos).focus)
        assertTrue(resolve(videos).automatic)
        val swapped = resolve(videos, CallFocus(self.id))
        assertEquals(CallFocus(self.id), swapped.focus)
        assertFalse(swapped.automatic)
    }

    @Test fun localCameraStaysInPreviewWhenPartnerCameraStops() {
        assertEquals(CallFocus(remote.id), resolve(setOf("remote:camera"), CallFocus(self.id)).focus)
        assertEquals(CallFocus(remote.id), resolve(setOf("self:camera"), CallFocus(remote.id)).focus)
        assertEquals(CallFocus(self.id), resolve(setOf("self:camera"), CallFocus(self.id)).focus)
        assertEquals(CallFocus(self.id), resolve(setOf("self:camera"), people = listOf(self)).focus)
    }

    @Test fun lastCameraOffClearsVideoAndFocusInsteadOfLeavingAnExpandedAvatar() {
        val stopped = resolve(emptySet(), CallFocus(remote.id))
        assertFalse(stopped.videoMode)
        assertNull(stopped.focus)
        assertFalse(stopped.automatic)
    }

    @Test fun unrelatedVideoCannotKeepAnInactiveCameraFocused() {
        assertFalse(CallFocus(remote.id).isAvailable(peers, self.id, setOf("self:camera", "remote:screen")))
        val result = resolve(setOf("self:camera"), CallFocus(remote.id), direct = false)
        assertTrue(result.videoMode)
        assertNull(result.focus)
    }

    @Test fun anAdditionalParticipantRestoresTheSharedGridWithoutLosingSources() {
        val result = resolve(setOf("remote:camera"), people = peers + RoomPeer("third", "Sam", null, false, false))
        assertTrue(result.videoMode)
        assertNull(result.focus)
    }

    @Test fun departedParticipantCannotHoldTheCallInVideoMode() {
        val result = resolve(setOf("remote:camera"), CallFocus(remote.id), people = listOf(self))
        assertFalse(result.videoMode)
        assertNull(result.focus)
    }

    @Test fun screenSharingDoesNotAccidentallyBecomeCameraFullscreen() {
        val tracks = setOf("self:camera", "remote:screen")
        assertNull(resolve(tracks).focus)
        assertEquals(CallFocus(remote.id, true), resolve(tracks, CallFocus(remote.id, true)).focus)
        assertEquals(CallFocus(remote.id), resolve(setOf("self:camera"), CallFocus(remote.id, true)).focus)
    }
}
