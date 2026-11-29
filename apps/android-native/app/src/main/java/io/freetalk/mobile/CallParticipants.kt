package io.freetalk.mobile

import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.zIndex

@Composable
internal fun CallParticipants(peers: List<RoomPeer>, selfId: String, media: NativeCallMedia?, videoMode: Boolean,
    focused: String?, onFocus: (String?) -> Unit, modifier: Modifier = Modifier,
    screenFullscreen: Boolean = false, onFullscreenChat: (() -> Unit)? = null,
    directCall: Boolean = false, automaticFocus: Boolean = false, cameraStage: Boolean = false, waitingPeer: RoomPeer? = null) {
    val selected = peers.firstOrNull { videoMode && it.id == focused }
    val others = peers.filter { it.id != selected?.id }
    val mini = if (selected == null || screenFullscreen) null else
        others.firstOrNull { it.id == selfId && media?.camera == true }
            ?: others.firstOrNull { peer -> media?.videos?.keys?.any { it.startsWith("${peer.videoPrefix(selfId)}:") } == true }
            ?: others.firstOrNull { it.id != selfId }.takeIf { directCall && cameraStage && selected.id == selfId }
    var dx by remember(selfId) { mutableFloatStateOf(0f) }
    var dy by remember(selfId) { mutableFloatStateOf(0f) }
    var dragging by remember { mutableStateOf(false) }
    val hero = if (directCall && peers.size <= 2 && !videoMode) waitingPeer ?: peers.firstOrNull { it.id != selfId } ?: peers.firstOrNull() else null
    val displayedPeers = if (hero == waitingPeer && waitingPeer != null && peers.none { it.id == waitingPeer.id }) peers + waitingPeer else peers
    val container = if (screenFullscreen || cameraStage) Modifier.clipToBounds().background(Color.Black)
        else Modifier.clip(RoundedCornerShape(18.dp))
    BoxWithConstraints(modifier.fillMaxSize().then(container)) {
        val width = maxWidth.value.coerceAtLeast(1f)
        val height = maxHeight.value.coerceAtLeast(1f)
        val grid = remember(width, height, displayedPeers.size, videoMode) {
            if (videoMode) CallTileLayout.calculate(width, height, displayedPeers.size) else CallTileLayout.audio(width, height, displayedPeers.size)
        }
        val scroll = rememberScrollState()
        val canvas = if (selected == null && hero == null) grid.canvasHeight else height
        val canvasHeight by animateDpAsState(canvas.dp, tween(220), label = "call grid height")
        LaunchedEffect(selected?.id, videoMode, hero?.id) { if (scroll.value != 0) scroll.scrollTo(0) }
        Box(Modifier.fillMaxSize().verticalScroll(scroll, enabled = selected == null && hero == null && grid.canvasHeight > height + 1f)) {
            Box(Modifier.fillMaxWidth().height(canvasHeight)) {
                displayedPeers.forEachIndexed { index, peer -> key(peer.id) {
                    val primary = selected?.id == peer.id
                    val preview = mini?.id == peer.id
                    val isHero = hero?.id == peer.id
                    val shown = if (hero != null) isHero else selected == null || primary || preview
                    val frame = when {
                        isHero -> CallTileFrame(0f, 0f, width, height)
                        primary -> CallTileFrame(0f, 0f, width, height)
                        preview -> CallTileLayout.preview(width, height, 1f, dx, dy)
                        else -> grid.frames[index]
                    }
                    val x by animateDpAsState(frame.x.dp, tween(if (dragging && preview) 0 else 220), label = "tile x")
                    val y by animateDpAsState(frame.y.dp, tween(if (dragging && preview) 0 else 220), label = "tile y")
                    val w by animateDpAsState(frame.width.dp, tween(220), label = "tile width")
                    val h by animateDpAsState(frame.height.dp, tween(220), label = "tile height")
                    val opacity by animateFloatAsState(if (shown) 1f else 0f, tween(180), label = "tile opacity")
                    val position = Modifier.zIndex(if (preview) 3f else if (primary) 2f else 1f)
                        .offset(x, y).size(w, h).alpha(opacity)
                    val interaction = when {
                        !shown -> Modifier.clearAndSetSemantics {}
                        preview -> Modifier.pointerInput(width, height, peer.id) {
                            detectDragGestures(onDragStart = { dragging = true }, onDragEnd = { dragging = false }, onDragCancel = { dragging = false }) { change, pan ->
                                change.consume()
                                val current = CallTileLayout.preview(width, height, 1f, dx, dy)
                                val origin = CallTileLayout.preview(width, height, 1f, 0f, 0f)
                                val next = CallTileLayout.preview(width, height, 1f,
                                    current.x - origin.x + pan.x / density, current.y - origin.y + pan.y / density)
                                dx = next.x - origin.x
                                dy = next.y - origin.y
                            }
                        }.clickable(onClickLabel = "Поменять видео местами") { onFocus(peer.id) }
                        videoMode && selected == null && (media == null || media.videos.keys.any { it.startsWith("${peer.videoPrefix(selfId)}:") }) -> Modifier.clickable(onClickLabel = "Раскрыть ${peer.name}") { onFocus(peer.id) }
                        else -> Modifier
                    }
                    ParticipantTile(peer, selfId, media, position.then(interaction), videoMode, preview, shown, w.value,
                        edgeToEdge = (screenFullscreen || cameraStage) && primary, hero = isHero, height = h.value,
                        waiting = peer.id == waitingPeer?.id)
                } }
            }
        }
        if (selected != null && !cameraStage && !automaticFocus) {
            val insets = if (screenFullscreen) Modifier.windowInsetsPadding(
                WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal)) else Modifier
            val control = Modifier.size(48.dp)
                .background(MobileDesign.background.copy(alpha = .86f), RoundedCornerShape(12.dp))
            Row(Modifier.align(Alignment.TopStart).fillMaxWidth().then(insets).padding(10.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                WebIconButton(onClick = { onFocus(null) }, modifier = control) {
                    WebIcon(WebIcons.ArrowBack, "Вернуться к участникам")
                }
                if (screenFullscreen && onFullscreenChat != null) {
                    WebIconButton(onClick = onFullscreenChat, modifier = control) {
                        WebIcon(WebIcons.ChatBubbleOutline, "Чат во время звонка")
                    }
                }
            }
        }
    }
}

internal fun RoomPeer.videoPrefix(selfId: String) = if (id == selfId) "self" else id

@Composable
private fun ParticipantTile(peer: RoomPeer, selfId: String, media: NativeCallMedia?, modifier: Modifier,
    videoMode: Boolean, compact: Boolean, visible: Boolean, width: Float, edgeToEdge: Boolean, hero: Boolean, height: Float, waiting: Boolean) {
    val self = peer.id == selfId
    val prefix = peer.videoPrefix(selfId)
    val screen = media?.videos?.get("$prefix:screen")
    val track = screen ?: media?.videos?.get("$prefix:camera")
    val label = peer.name + if (self) " · вы" else ""
    val shape = RoundedCornerShape(18.dp)
    val decoration = if (hero) Modifier else if (edgeToEdge) Modifier.clipToBounds().background(if (track == null) MobileDesign.canvas else Color.Black)
        else Modifier.clip(shape).background(MobileDesign.incoming).border(1.dp, MobileDesign.stroke, shape)
    Box(modifier.then(decoration).testTag(if (compact) "call-pip" else if (hero) "call-voice-avatar" else "call-participant-${peer.id}"), contentAlignment = Alignment.Center) {
        if (hero) {
            val speaking = media?.speaking?.contains(peer.id) == true
            val avatarSize = (height * .38f).coerceIn(56f, 132f).dp
            Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(if (height < 240) 8.dp else 18.dp)) {
                Box(Modifier.border(2.dp, if (speaking) MobileDesign.green else MobileDesign.stroke.copy(alpha = .5f), CircleShape)
                    .padding(5.dp)) { MobileAvatar(peer.name, peer.avatar, avatarSize) }
                MobileText(label, fontSize = if (height < 240) 18.sp else 25.sp, fontWeight = FontWeight.SemiBold,
                    maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(horizontal = 20.dp))
                MobileText(if (waiting) "Вызываем…" else if (peer.muted) "Микрофон выключен" else if (speaking) "Говорит" else if (self) "Ожидаем собеседника" else media?.connections?.get(peer.id) ?: "Подключение…",
                    color = MobileDesign.muted, fontSize = 13.sp)
            }
        } else if (videoMode) {
            Column(Modifier.padding(horizontal = 6.dp).then(if (track != null) Modifier.clearAndSetSemantics {} else Modifier), horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(8.dp)) {
                MobileAvatar(peer.name, peer.avatar, if (width < 140 || compact) 32.dp else if (edgeToEdge) (height * .38f).coerceIn(56f, 132f).dp else 56.dp)
                MobileText(label, fontSize = if (compact) 10.sp else if (edgeToEdge) 23.sp else 13.sp, fontWeight = FontWeight.SemiBold,
                    maxLines = 1, overflow = TextOverflow.Ellipsis, color = if (edgeToEdge && track != null) Color.White else MobileDesign.text)
            }
        } else if (!videoMode) {
            Row(Modifier.fillMaxSize().padding(12.dp), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(9.dp)) {
                MobileAvatar(peer.name, peer.avatar, 44.dp)
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                    MobileText(label, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    MobileText(if (self) "Вы в звонке" else media?.connections?.get(peer.id) ?: "Подключение…",
                        color = MobileDesign.muted, fontSize = 11.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                }
                if (width >= 155) {
                    if (peer.deafened) WebIcon(WebIcons.HeadsetOff, "Наушники выключены", Modifier.size(16.dp), tint = MobileDesign.red)
                    else if (peer.muted) WebIcon(WebIcons.MicOff, "Микрофон выключен", Modifier.size(16.dp), tint = MobileDesign.red)
                    else if (width >= 230) VoiceLevelIndicator(media?.levels?.get(peer.id) ?: 0f, media?.speaking?.contains(peer.id) == true)
                }
            }
        }
        if (track != null && media != null) {
            key(screen != null) {
                RoomVideo(track, media, self && screen == null && MobilePreferences.mirrorSelf,
                    Modifier.fillMaxSize(), fit = screen != null, visible = visible)
            }
            if (!edgeToEdge) MobileText(label, fontSize = if (compact) 10.sp else 12.sp, color = Color.White,
                    maxLines = 1, overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.align(Alignment.BottomStart).fillMaxWidth().background(Color.Black.copy(alpha = .56f))
                        .padding(horizontal = 9.dp, vertical = if (compact) 5.dp else 8.dp))
        }
    }
}
