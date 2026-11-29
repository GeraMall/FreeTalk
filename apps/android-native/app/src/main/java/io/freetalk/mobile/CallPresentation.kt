package io.freetalk.mobile

internal data class CallFocus(val peerId: String, val screen: Boolean = false) {
    fun isAvailable(peers: List<RoomPeer>, selfId: String, videos: Set<String>): Boolean {
        val peer = peers.firstOrNull { it.id == peerId } ?: return false
        return "${peer.videoPrefix(selfId)}:${if (screen) "screen" else "camera"}" in videos
    }
}

/** Derive the layout from live sources, never from a previous camera-on layout. */
internal data class CallPresentation(val videoMode: Boolean, val focus: CallFocus?, val automatic: Boolean) {
    companion object {
        fun resolve(peers: List<RoomPeer>, selfId: String, videos: Set<String>, requested: CallFocus?, direct: Boolean): CallPresentation {
            val active = peers.filter { peer -> videos.any { it.startsWith("${peer.videoPrefix(selfId)}:") } }
            val explicit = requested?.takeIf { it.isAvailable(peers, selfId, videos) }
            if (explicit != null) return CallPresentation(true, explicit, false)
            // An additional participant restores the shared layout. Screen shares remain opt-in fullscreen.
            if (direct && peers.size <= 2 && videos.none { it.endsWith(":screen") }) {
                val camera = active.firstOrNull { it.id != selfId } ?: active.firstOrNull()
                if (camera != null) return CallPresentation(true, CallFocus(camera.id), true)
            }
            return CallPresentation(active.isNotEmpty(), null, false)
        }
    }
}
