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
                if (active.isNotEmpty()) {
                    // Keep the conversation partner on stage when only our camera is on.
                    // Their avatar is also the return target after expanding self video.
                    val main = peers.firstOrNull { it.id != selfId } ?: active.first()
                    return CallPresentation(true, CallFocus(main.id), true)
                }
            }
            return CallPresentation(active.isNotEmpty(), null, false)
        }
    }
}
