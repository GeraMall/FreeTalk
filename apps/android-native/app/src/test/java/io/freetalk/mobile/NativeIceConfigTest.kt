package io.freetalk.mobile

import org.junit.Assert.*
import org.junit.Test
import org.webrtc.PeerConnection

class NativeIceConfigTest {
    private fun endpoint(password: String = "local-test", url: String = "turn:127.0.0.1:3478") =
        PeerConnection.IceServer.builder(url).setUsername("fixture").setPassword(password).createIceServer()

    @Test fun repeatedServerConfigDoesNotUseSdkEqualsWithNullTlsLists() {
        val first = endpoint(); val repeated = endpoint()
        assertNull(first.tlsAlpnProtocols)
        assertNull(first.tlsEllipticCurves)
        // beta.236's `updated != ice` throws this exact failure on a repeated config.
        assertThrows(NullPointerException::class.java) { first.equals(repeated) }
        assertTrue(sameIceServers(listOf(first), listOf(repeated)))
    }

    @Test fun credentialRotationAndEndpointChangesAreApplied() {
        assertFalse(sameIceServers(listOf(endpoint()), listOf(endpoint(password = "rotated"))))
        assertFalse(sameIceServers(listOf(endpoint()), listOf(endpoint(url = "turns:127.0.0.1:443"))))
        assertFalse(sameIceServers(listOf(endpoint()), emptyList()))
        assertTrue(sameIceServers(emptyList(), emptyList()))
    }

    @Test fun optionalTlsPoliciesAreComparedWithoutNullDereference() {
        val configured = PeerConnection.IceServer.builder("turns:127.0.0.1:443")
            .setTlsAlpnProtocols(listOf("h2")).setTlsEllipticCurves(listOf("P-256")).createIceServer()
        val defaults = PeerConnection.IceServer.builder("turns:127.0.0.1:443").createIceServer()
        assertFalse(sameIceServers(listOf(configured), listOf(defaults)))
        assertFalse(sameIceServers(listOf(defaults), listOf(configured)))
        assertTrue(sameIceServers(listOf(configured), listOf(configured)))
    }
}
