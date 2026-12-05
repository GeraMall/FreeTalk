package io.freetalk.mobile

import androidx.activity.compose.BackHandler
import android.Manifest
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.projection.MediaProjectionManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil.compose.AsyncImage
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.util.UUID

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NativeRoomScreen(user: SignedInUser, roomId: String, status: String, signaling: RoomSignaling, api: FreeTalkApi,
    chats: List<ChatSummary>, friends: List<FriendSummary>, onLeave: () -> Unit, expanded: Boolean = true, onMinimize: () -> Unit = {}, onQuality: (String) -> Unit = {},
    onConversationChat: ((String) -> Unit)? = null) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val state = signaling.room
    var media by remember(roomId) { mutableStateOf<NativeCallMedia?>(null) }
    var sheet by remember { mutableStateOf<String?>(null) }
    var tabletVisible by remember(roomId) { mutableStateOf(false) }
    var feedback by remember(roomId) { mutableStateOf("") }
    var startupFailed by remember(roomId) { mutableStateOf(false) }
    LaunchedEffect(media, NativeSettingsStore.revision) {
        runCatching { media?.applySettings() }.onFailure {
            media?.close(); startupFailed = true; feedback = "Не удалось подключить медиа"
        }
    }
    var now by remember { mutableStateOf(System.currentTimeMillis()) }
    val enteredAt = remember(roomId) { System.currentTimeMillis() }
    var pendingInvite by remember { mutableStateOf(false) }
    var focus by remember(roomId) { mutableStateOf<CallFocus?>(null) }
    var conversationChatId by remember(roomId) { mutableStateOf<String?>(null) }
    val conversation = chats.firstOrNull { it.id == conversationChatId }
    val directCall = conversation?.let { chat -> chat.type == "direct" &&
        state.peers.all { peer -> chat.members.any { it.id == peer.id } } } == true
    val waitingPeer = conversation?.takeIf { directCall }?.members?.firstOrNull { it.id != user.id }
        ?.takeIf { member -> state.peers.none { it.id == member.id } }
        ?.let { RoomPeer(it.id, it.displayName, it.avatarUrl, false, false) }
    val videos = media?.videos?.keys.orEmpty()
    val presentation = CallPresentation.resolve(state.peers, state.selfId, videos, focus, directCall)
    val hasVideo = presentation.videoMode
    val focused = presentation.focus
    val cameraStage = directCall && state.peers.size <= 2 && focused?.screen == false
    val screenFullscreen = focused?.screen == true
    val selectFocus: (String?) -> Unit = { id ->
        val peer = state.peers.firstOrNull { it.id == id }
        focus = peer?.let { CallFocus(it.id, "${it.videoPrefix(state.selfId)}:screen" in videos) }
    }
    LaunchedEffect(state.activity) {
        if (state.activity?.let { JSONObject(it).optBoolean("open") } == false) tabletVisible = false
    }
    LaunchedEffect(media?.sharing) { if (media?.sharing == true) tabletVisible = false }
    LaunchedEffect(media?.videos?.keys?.toSet()) {
        if (media?.videos?.keys?.any { it.endsWith(":screen") } == true) tabletVisible = false
    }
    LaunchedEffect(focus, videos, state.peers) { if (focus?.isAvailable(state.peers, state.selfId, videos) == false) focus = null }
    val mediaFailed = startupFailed || (media != null && media?.ready != true)
    LaunchedEffect(media?.connections?.toMap(), mediaFailed) { onQuality(when { mediaFailed || media?.connections?.values?.any { it.contains("Ошибка") } == true -> "poor"; media?.connections?.values?.any { it.contains("потер", ignoreCase = true) } == true -> "weak"; media?.connections?.values?.any { it == "Подключён" } == true -> "good"; else -> "connecting" }) }
    BackHandler(enabled = expanded) { if (focus != null) focus = null else { sheet = null; onMinimize() } }
    val secondary = MobileDesign.muted
    val link = "https://trlka.com/join/$roomId"
    val latestLeave by rememberUpdatedState(onLeave)
    val lifecycle = androidx.lifecycle.compose.LocalLifecycleOwner.current.lifecycle
    fun startService(extraTypes: Int = 0, action: () -> Unit) {
        if (CallService.afterStart != null) return
        CallService.afterStart = { runCatching(action)
            .onSuccess { startupFailed = false; feedback = "" }
            .onFailure { startupFailed = media?.ready != true; feedback = "Не удалось подключить медиа" } }
        try {
            context.startForegroundService(Intent(context, CallService::class.java).putExtra("types",
                (if (android.os.Build.VERSION.SDK_INT >= 30) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0) or extraTypes))
        } catch (e: RuntimeException) {
            if (e !is SecurityException && e !is IllegalStateException) throw e
            CallService.afterStart = null
            CallService.onStartDenied?.invoke()
        }
    }
    val micPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { allowed ->
        if (allowed) startService { if (media?.ready != true) {
            media?.close()
            media = NativeCallMedia(context.applicationContext, signaling)
        } }
        else feedback = "Разрешите доступ к микрофону, чтобы подключить звук"
    }
    val cameraPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { allowed ->
        if (allowed) startService(ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA or (if (media?.sharing == true) ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION else 0)) {
            if (lifecycle.currentState.isAtLeast(androidx.lifecycle.Lifecycle.State.STARTED)) media?.startCamera()
        }
        else feedback = "Доступ к камере не разрешён"
    }
    val screenPermission = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val data = result.data
        if (result.resultCode == Activity.RESULT_OK && data != null) {
            startService(ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION or (if (media?.camera == true) ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA else 0)) { media?.startScreen(data) }
        }
    }
    val bluetoothPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { sheet = "audio" }
    DisposableEffect(lifecycle, media) {
        val observer = androidx.lifecycle.LifecycleEventObserver { _, event ->
            if (event == androidx.lifecycle.Lifecycle.Event.ON_STOP && (media?.camera == true || media?.cameraStarting == true))
                media?.stopCapture("camera")
        }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }
    DisposableEffect(roomId) {
        val activity = generateSequence(context) { (it as? android.content.ContextWrapper)?.baseContext }
            .filterIsInstance<Activity>().firstOrNull()
        val previousVolumeStream = activity?.volumeControlStream
        activity?.volumeControlStream = android.media.AudioManager.STREAM_VOICE_CALL
        CallService.onEnd = { latestLeave() }
        CallService.onStartDenied = { startupFailed = media?.ready != true; feedback = "Не удалось подключить медиа" }
        onDispose {
            if (previousVolumeStream != null) activity.volumeControlStream = previousVolumeStream
            CallService.afterStart = null; CallService.onStartDenied = null; CallService.onEnd = null
            media?.close(); context.stopService(Intent(context, CallService::class.java))
        }
    }
    LaunchedEffect(roomId) { micPermission.launch(Manifest.permission.RECORD_AUDIO) }
    LaunchedEffect(state.closed) { if (state.closed) onLeave() }
    LaunchedEffect(roomId, expanded) { if (expanded) while (true) { now = System.currentTimeMillis(); delay(1000) } }
    val elapsed = ((now - state.startedAt.coerceAtLeast(1)) / 1000).coerceAtLeast(0)
    LaunchedEffect(roomId) {
        // A room link and an incoming invitation can also belong to an existing chat.
        conversationChatId = runCatching { api.callContext(roomId)?.chatId }.getOrNull()
    }
    val openChat = {
        sheet = null
        val chatId = conversationChatId
        if (chatId != null && onConversationChat != null) onConversationChat(chatId)
        else sheet = "chat"
    }
    val toggleCamera = {
        if (media?.camera == true || media?.cameraStarting == true) media?.stopCapture("camera")
        else cameraPermission.launch(Manifest.permission.CAMERA)
        Unit
    }
    if (!expanded) return
    val configuration = LocalConfiguration.current
    val compact = configuration.screenWidthDp > configuration.screenHeightDp && configuration.screenHeightDp < 480
    Scaffold(containerColor = if (screenFullscreen) Color.Black else MobileDesign.canvas,
        contentWindowInsets = if (screenFullscreen) WindowInsets(0, 0, 0, 0) else ScaffoldDefaults.contentWindowInsets,
        topBar = {
        if (focused == null || cameraStage) CallHeader(conversation?.displayTitle(user.id) ?: "Комната с друзьями",
            if (mediaFailed) "Не удалось подключить медиа" else if (media?.connections?.values?.any { it == "Подключён" } == true) "Связь установлена" else if (state.peers.size < 2) "Ожидаем участников" else "Проверяем связь…",
            if (state.startedAt > 0) "%02d:%02d".format(elapsed / 60, elapsed % 60) else "…",
            onMinimize = { sheet = null; onMinimize() }, onChat = openChat, compact = compact)
    }, bottomBar = {
        if (!screenFullscreen) Column {
        if (NativeSettingsStore.string("transmissionMode") == "push-to-talk") {
            val engine = media
            var held by remember(engine) { mutableStateOf(false) }
            DisposableEffect(engine) { onDispose { engine?.pushToTalk(false) } }
            Surface(color = if (held) MobileDesign.accent else MobileDesign.canvas,
                shape = RoundedCornerShape(14.dp), modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp)
                    .pointerInput(engine) { detectTapGestures(onPress = {
                        held = true; engine?.pushToTalk(true)
                        try { tryAwaitRelease() } finally { held = false; engine?.pushToTalk(false) }
                    }) }) {
                MobileText(if (held) "Говорите…" else "Удерживайте, чтобы говорить", Modifier.padding(14.dp),
                    fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
            }
        }
        CallToolbar(
            muted = media?.muted != false, camera = media?.camera == true, sharing = media?.sharing == true, mediaReady = media?.ready == true,
            onMic = { media?.takeIf { it.ready }?.let { it.changeMuted(!it.muted) } ?: micPermission.launch(Manifest.permission.RECORD_AUDIO) },
            onAudio = { if (android.os.Build.VERSION.SDK_INT >= 31 && context.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED) bluetoothPermission.launch(Manifest.permission.BLUETOOTH_CONNECT) else sheet = "audio" },
            onCamera = toggleCamera,
            cameraStarting = media?.cameraStarting == true,
            onCameraOptions = { sheet = "camera" },
            onScreen = { if (media?.sharing == true) media?.stopCapture("screen") else sheet = "share" },
            onReaction = { sheet = "reactions" }, onChat = openChat, onMore = { sheet = "menu" }, onLeave = onLeave,
            compact = compact,
            onActivity = {
                if (state.activity == null) feedback = "Подключаем общий планшет…"
                else {
                    if (!JSONObject(state.activity!!).optBoolean("open")) signaling.activity(JSONObject().put("kind", "open"))
                    sheet = null
                    tabletVisible = true
                }
            },
        )
        }
    }) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)
            .padding(horizontal = if (screenFullscreen || cameraStage) 0.dp else if (compact) 10.dp else 16.dp),
            verticalArrangement = Arrangement.spacedBy(if (compact) 6.dp else 14.dp)) {
            if (focused == null && (!directCall || state.peers.size > 2)) Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                MobileText("Участники · ${state.peers.size} из 8", Modifier.weight(1f), fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                WebTextButton(onClick = { sheet = "invite" }, enabled = state.peers.size < 8) { WebIcon(WebIcons.PersonAdd, null, Modifier.size(16.dp)); MobileText("Добавить", Modifier.padding(start = 6.dp), fontSize = 12.sp) }
            }
            if (!screenFullscreen && (feedback.isNotBlank() || media?.error?.isNotBlank() == true))
                MobileText(feedback.ifBlank { media?.error.orEmpty() }, color = MobileDesign.red, fontSize = 12.sp)
            if (!screenFullscreen && (mediaFailed || (media != null && state.peers.size > 1 && now - enteredAt > 15_000 &&
                media?.connections?.values?.none { it == "Подключён" } == true))) {
                WebOutlinedButton(onClick = {
                    if (media?.ready == true) media?.retryConnection()
                    else micPermission.launch(Manifest.permission.RECORD_AUDIO)
                }) { MobileText("Повторить подключение") }
            }
            CallParticipants(state.peers, state.selfId, media, hasVideo, focused?.peerId, selectFocus, Modifier.weight(1f),
                screenFullscreen = screenFullscreen, onFullscreenChat = openChat, directCall = directCall,
                automaticFocus = presentation.automatic, cameraStage = cameraStage, waitingPeer = waitingPeer)
        }
    }
    if (tabletVisible) androidx.compose.ui.window.Dialog(
        onDismissRequest = { tabletVisible = false },
        properties = androidx.compose.ui.window.DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        Box(Modifier.fillMaxSize().background(MobileDesign.background).safeDrawingPadding()) {
            NativeTablet(signaling, media) { tabletVisible = false }
        }
    }
    if (sheet != null) ModalBottomSheet(onDismissRequest = { sheet = null }, containerColor = MobileDesign.canvas) {
        Column(Modifier.fillMaxWidth().padding(20.dp).imePadding(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            when (sheet) {
                "share" -> Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    MobileText("Демонстрация экрана", fontSize = 22.sp, fontWeight = FontWeight.Bold)
                    ScreenShareOptions()
                    WebButton(onClick = {
                        sheet = null
                        screenPermission.launch(context.getSystemService(MediaProjectionManager::class.java).createScreenCaptureIntent())
                    }, modifier = Modifier.fillMaxWidth(), enabled = media != null) { MobileText("Показать экран") }
                }
                "camera" -> {
                    MobileText("Камера", fontSize = 22.sp, fontWeight = FontWeight.Bold)
                    WebTextButton(enabled = media != null, onClick = { sheet = null; toggleCamera() }) {
                        MobileText(if (media?.camera == true || media?.cameraStarting == true) "Выключить камеру" else "Включить камеру")
                    }
                    WebTextButton(enabled = media?.camera == true, onClick = { media?.switchCamera(); sheet = null }) { MobileText("Переключить переднюю / заднюю камеру") }
                }
                "menu" -> {
                    MobileText("Функции звонка", fontSize = 22.sp, fontWeight = FontWeight.Bold)
                    WebTextButton(onClick = { sheet = "camera" }) { MobileText("Камера и переключение объектива") }
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) { MobileText("Зеркалить свою камеру", Modifier.weight(1f)); WebSwitch(MobilePreferences.mirrorSelf, { MobilePreferences.mirrorSelf = it; MobilePreferences.save(context) }) }
                    WebTextButton(onClick = openChat) { MobileText(if (conversationChatId != null) "Показать чат" else "Чат комнаты · ${state.messages.size}") }
                    WebTextButton(onClick = { sheet = "reactions" }) { MobileText("Отправить реакцию") }
                    WebTextButton(onClick = { if (android.os.Build.VERSION.SDK_INT >= 31 && context.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED) bluetoothPermission.launch(Manifest.permission.BLUETOOTH_CONNECT) else sheet = "audio" }) { MobileText("Выбрать устройство звука") }
                    WebTextButton(enabled = media != null, onClick = {
                        sheet = null
                        if (media?.sharing == true) media?.stopCapture("screen")
                        else sheet = "share"
                    }) { MobileText(if (media?.sharing == true) "Остановить показ экрана" else "Показать экран") }
                    WebTextButton(onClick = { sheet = "invite" }) { MobileText("Пригласить друзей") }
                }
                "audio" -> {
                    MobileText("Выход звука", fontWeight = FontWeight.Bold)
                    media?.routes()?.forEach { (id, name) -> WebTextButton(onClick = { media?.route(id); sheet = null }) { MobileText(name) } }
                    if (media == null) MobileText("Сначала разрешите доступ к микрофону")
                }
                "reactions" -> Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly) {
                    listOf("👍", "❤️", "😂", "🎉", "🔥").forEach { emoji -> WebTextButton(onClick = {
                        if (!signaling.send(JSONObject().put("type", "reaction").put("id", UUID.randomUUID().toString()).put("reaction", emoji))) feedback = "Нет соединения"
                        sheet = null
                    }) { MobileText(emoji, fontSize = 27.sp) } }
                }
                "invite" -> {
                    MobileText("Пригласить в звонок", fontSize = 22.sp, fontWeight = FontWeight.Bold)
                    WebTextButton(onClick = { context.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("Приглашение Trlka", link)); feedback = "Ссылка скопирована"; sheet = null }) { MobileText("Скопировать ссылку") }
                    WebTextButton(onClick = { context.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, link), "Пригласить в звонок")) }) { MobileText("Поделиться ссылкой…") }
                    LazyColumn(Modifier.heightIn(max = 300.dp)) {
                        item { MobileText("Друзья", color = secondary) }
                        items(friends, key = { "friend:${it.id}" }) { friend ->
                            WebTextButton(enabled = !pendingInvite, onClick = { pendingInvite = true; scope.launch {
                                runCatching { api.inviteToCall(roomId, listOf(friend.id)) }.onSuccess { feedback = "Приглашение в звонок отправлено"; sheet = null }.onFailure { feedback = it.message ?: "Не удалось отправить" }
                                pendingInvite = false
                            } }) { MobileText(friend.displayName) }
                        }
                        item { MobileText("Чаты и группы", color = secondary) }
                        items(chats, key = { it.id }) { chat ->
                        val invitees = chat.members.map { it.id }.filter { it != user.id && state.peers.none { peer -> peer.id == it } }
                        WebTextButton(enabled = !pendingInvite && invitees.isNotEmpty(), onClick = { pendingInvite = true; scope.launch { runCatching { api.inviteToCall(roomId, invitees) }.onSuccess { feedback = "Участники приглашены"; sheet = null }.onFailure { feedback = it.message ?: "Не удалось отправить" }; pendingInvite = false } }) { MobileText(chat.displayTitle(user.id)) }
                    } }
                }
                "chat" -> NativeRoomChat(signaling)
            }
        }
    }
}
