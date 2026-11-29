package io.freetalk.mobile

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
internal fun CallHeader(title: String, status: String, time: String, onMinimize: () -> Unit, onChat: () -> Unit,
    compact: Boolean = false) {
    Row(Modifier.fillMaxWidth().windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal))
        .padding(horizontal = 10.dp, vertical = if (compact) 2.dp else 8.dp), verticalAlignment = Alignment.CenterVertically) {
        WebIconButton(onClick = onMinimize) { WebIcon(WebIcons.ArrowBack, "Свернуть звонок") }
        Column(Modifier.weight(1f).padding(horizontal = 6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            MobileText(title, fontWeight = androidx.compose.ui.text.font.FontWeight.SemiBold, fontSize = 14.sp,
                maxLines = 1, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
            MobileText(status, color = MobileDesign.muted, fontSize = 10.sp, maxLines = 1)
        }
        if (time.isNotBlank()) MobileText(time, color = MobileDesign.muted, fontSize = 10.sp)
        Box(Modifier.padding(start = 8.dp).height(48.dp).clip(RoundedCornerShape(24.dp))
            .clickable(role = Role.Button, onClickLabel = "Чат", onClick = onChat), contentAlignment = Alignment.Center) {
            Row(Modifier.height(36.dp).clip(RoundedCornerShape(18.dp)).background(MobileDesign.text.copy(alpha = .07f))
                .padding(horizontal = 11.dp), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                WebIcon(WebIcons.ChatBubbleOutline, null, Modifier.size(20.dp), tint = MobileDesign.text)
                MobileText("Чат", fontSize = 12.sp, color = MobileDesign.text)
            }
        }
    }
}

@Composable
fun CallToolbar(muted: Boolean, camera: Boolean, sharing: Boolean, mediaReady: Boolean,
    onMic: () -> Unit, onAudio: () -> Unit, onCamera: () -> Unit, onCameraOptions: () -> Unit,
    onScreen: () -> Unit, onReaction: () -> Unit, onChat: () -> Unit, onMore: () -> Unit, onLeave: () -> Unit,
    onActivity: (() -> Unit)? = null, cameraStarting: Boolean = false, compact: Boolean = false) {
    BoxWithConstraints(Modifier.fillMaxWidth().windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom + WindowInsetsSides.Horizontal))
        .padding(horizontal = 10.dp, vertical = if (compact) 4.dp else 10.dp), contentAlignment = Alignment.Center) {
        val count = if (onActivity != null) 5 else 4
        val gap = 8.dp
        val diameter = minOf(if (compact) 48.dp else 52.dp, (maxWidth - gap * (count - 1)) / count).coerceAtLeast(48.dp)
        Row(horizontalArrangement = Arrangement.spacedBy(gap)) {
            val control = Modifier.width(diameter)
            CallCircle(if (muted) WebIcons.MicOff else WebIcons.Mic, "Микрофон", if (muted) MobileDesign.red else MobileDesign.text,
                control, active = !muted, onClick = onMic)
            CallCircle(if (camera) WebIcons.Videocam else WebIcons.VideocamOff, "Камера", if (camera || cameraStarting) MobileDesign.accent else MobileDesign.muted,
                control, active = camera, enabled = mediaReady, pending = cameraStarting, onClick = onCamera)
            if (onActivity != null) CallCircle(WebIcons.Category, "Игры", MobileDesign.text, control, onClick = onActivity)
            CallCircle(WebIcons.MoreHoriz, "Ещё", MobileDesign.text, control, onClick = onMore)
            CallCircle(WebIcons.PhoneHangup, "Выйти", Color.White, control, destructive = true, onClick = onLeave)
        }
    }
}

@Composable
private fun CallCircle(icon: ImageVector, title: String, tint: Color, modifier: Modifier, active: Boolean = false,
    enabled: Boolean = true, destructive: Boolean = false, pending: Boolean = false, onClick: () -> Unit) {
    val interaction = remember { MutableInteractionSource() }
    Column(modifier.clickable(interactionSource = interaction, indication = null, enabled = enabled,
        role = Role.Button, onClickLabel = title, onClick = onClick),
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        val accented = active && tint == MobileDesign.accent
        Box(Modifier.fillMaxWidth().aspectRatio(1f).clip(CircleShape)
            .background(if (destructive) Color(0xFFE8315C) else if (accented) MobileDesign.accent.copy(alpha = .15f) else MobileDesign.text.copy(alpha = .07f))
            .border(1.dp, if (destructive) Color.Transparent else if (accented) MobileDesign.accent.copy(alpha = .45f) else MobileDesign.stroke.copy(alpha = .6f), CircleShape)
            .indication(interaction, ripple()), contentAlignment = Alignment.Center) {
            if (pending) CircularProgressIndicator(Modifier.size(20.dp), color = tint, strokeWidth = 2.dp)
            else WebIcon(icon, title, Modifier.size(22.dp), tint = tint.copy(alpha = if (enabled) 1f else .4f))
        }
        MobileText(title, color = if (destructive) MobileDesign.text else MobileDesign.muted, fontSize = 10.sp, maxLines = 1)
    }
}
