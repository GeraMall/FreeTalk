package io.freetalk.mobile

import org.webrtc.PeerConnection

/** The bundled IceServer.equals dereferences nullable optional TLS lists. */
internal fun sameIceServers(left: List<PeerConnection.IceServer>, right: List<PeerConnection.IceServer>): Boolean =
    left.size == right.size && left.indices.all { index ->
        val a = left[index]; val b = right[index]
        a.urls == b.urls && a.username == b.username && a.password == b.password &&
            a.tlsCertPolicy == b.tlsCertPolicy && a.hostname == b.hostname &&
            a.tlsAlpnProtocols == b.tlsAlpnProtocols && a.tlsEllipticCurves == b.tlsEllipticCurves
    }
