package io.freetalk.mobile

import androidx.compose.foundation.layout.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.key
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch
import kotlinx.coroutines.delay
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.withTimeout
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.compose.ui.platform.LocalContext
import androidx.compose.runtime.rememberUpdatedState
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import coil.compose.AsyncImage
import java.security.SecureRandom
import java.time.OffsetDateTime
import java.time.format.DateTimeFormatter
import java.util.Locale

class MainActivity : ComponentActivity() {
    private var pendingNavigation by mutableStateOf<android.content.Intent?>(null)

    override fun onNewIntent(intent: android.content.Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        pendingNavigation = intent
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        pendingNavigation = intent
        enableEdgeToEdge(statusBarStyle = androidx.activity.SystemBarStyle.dark(android.graphics.Color.TRANSPARENT), navigationBarStyle = androidx.activity.SystemBarStyle.dark(android.graphics.Color.TRANSPARENT))
        MobilePreferences.load(this)
        val api = FreeTalkApi(SessionStore(this))
        val cache = MediaCache(this).also { it.trim() }
        setContent { FreeTalkNativeApp(api, cache, pendingNavigation) {
            pendingNavigation = null
            setIntent(android.content.Intent(this, MainActivity::class.java))
        } }
    }
}

internal val colors = darkColorScheme(
    primary = Color(0xFF8DA6DC), background = Color(0xFF040B14),
    surface = Color(0xFF101E2E), surfaceVariant = Color(0xFF1A2C48),
    outline = Color(0xFF29384E), secondary = Color(0xFF8DA6DC), onSurfaceVariant = Color(0xFF9AABC1),
    onPrimary = Color(0xFF02101A), onBackground = Color(0xFFF4F8FF), onSurface = Color(0xFFF4F8FF),
)
private val muted get() = MobileDesign.muted
private val good get() = if (MobilePreferences.theme == "light") Color(0xFF16764F) else Color(0xFF55EFB7)
private val danger = Color(0xFFFF8096)
private val cyanBlueGradient = Brush.linearGradient(
    listOf(Color(0xFF8DA6DC), Color(0xFF8DA6DC), Color(0xFF4B7FFF)),
)
private val appBackground get() = Brush.verticalGradient(listOf(MobileDesign.background, MobileDesign.background))

internal enum class AuthPage { Login, Register, Verify }

@Composable
private fun FreeTalkNativeApp(api: FreeTalkApi, cache: MediaCache, navigation: android.content.Intent?, consumeNavigation: () -> Unit) {
    val appContext = LocalContext.current.applicationContext
    var user by remember { mutableStateOf<SignedInUser?>(null) }
    var restoring by remember { mutableStateOf(true) }
    var restoreError by remember { mutableStateOf<String?>(null) }
    var restoreAttempt by remember { mutableStateOf(0) }
    var status by remember { mutableStateOf("") }
    var authPage by remember { mutableStateOf(AuthPage.Login) }
    var verificationEmail by remember { mutableStateOf("") }
    var recovery by remember { mutableStateOf(false) }
    var challenge by remember { mutableStateOf<kotlinx.coroutines.CompletableDeferred<String?>?>(null) }
    val scope = rememberCoroutineScope()
    suspend fun requestToken(): String? {
        val pending = kotlinx.coroutines.CompletableDeferred<String?>()
        challenge = pending
        return try { pending.await() } finally { if (challenge === pending) challenge = null }
    }

    LaunchedEffect(restoreAttempt) {
        restoring = true
        restoreError = null
        try { user = api.restore() }
        catch (error: kotlinx.coroutines.CancellationException) { throw error }
        catch (_: Exception) { restoreError = "Не удалось подключиться к TRLKA. Ваш вход сохранён." }
        finally { restoring = false }
    }

    val activeColors = if (user == null) colors else mobileColorScheme()
    MobileSystemBars(user == null || MobilePreferences.theme != "light")
    MaterialTheme(colorScheme = activeColors, typography = freeTalkTypography, shapes = freeTalkShapes) {
        Surface(Modifier.fillMaxSize(), color = activeColors.background) {
            when {
                restoring -> BrandedStartupScreen()
                restoreError != null -> Column(
                    Modifier.fillMaxSize().background(Color(0xFF060C14)).safeDrawingPadding().padding(24.dp),
                    verticalArrangement = Arrangement.Center,
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    MobileText(restoreError.orEmpty(), color = Color(0xFF9AABC1))
                    Spacer(Modifier.height(16.dp))
                    WebButton(onClick = { restoreAttempt++ }) { MobileText("Повторить") }
                }
                user == null && recovery -> PasswordRecoveryScreen(api) { recovery = false }
                user == null -> BrandedAuthScreen(
                    page = authPage,
                    status = status,
                    verificationEmail = verificationEmail,
                    onPage = { authPage = it; status = "" },
                    onRecovery = { recovery = true },
                    onLogin = { login, password ->
                        status = "Входим…"
                        scope.launch {
                            runCatching { withAuthCaptcha(::requestToken) { token -> api.login(login, password, token) } }
                                .onSuccess { user = it.user; status = "" }
                                .onFailure {
                                    if (it is CaptchaDismissed) { status = ""; return@onFailure }
                                    if (it is ApiException && it.code == "EMAIL_NOT_VERIFIED") {
                                        verificationEmail = login.takeIf { value -> AuthValidation.email(value) }.orEmpty()
                                        authPage = AuthPage.Verify
                                    }
                                    status = it.message ?: "Не удалось войти"
                                }
                        }
                    },
                    onRegister = { email, username, name, password, birthDate, legalVersion ->
                        status = "Создаём аккаунт…"
                        scope.launch {
                            runCatching { withAuthCaptcha(::requestToken) { token -> api.register(email, username, name, password, birthDate, legalVersion, token) } }
                                .onSuccess { verificationEmail = email; authPage = AuthPage.Verify; status = "Код отправлен на почту" }
                                .onFailure { status = if (it is CaptchaDismissed) "" else it.message ?: "Не удалось зарегистрироваться" }
                        }
                    },
                    onVerify = { email, code ->
                        status = "Проверяем код…"
                        scope.launch {
                            runCatching { api.verifyEmail(email, code) }
                                .onSuccess { user = it.user; status = "" }
                                .onFailure { status = it.message ?: "Код не принят" }
                        }
                    },
                    onResend = { email ->
                        scope.launch {
                            runCatching { api.resendVerification(email) }
                                .onSuccess { status = "Новое письмо отправлено" }
                                .onFailure { status = it.message ?: "Не удалось отправить код" }
                        }
                    },
                )
                else -> NativeShell(
                    api = api, cache = cache, user = user!!,
                    navigation = navigation, consumeNavigation = consumeNavigation,
                    onLogout = {
                        appContext.getSharedPreferences("push", android.content.Context.MODE_PRIVATE).edit().remove("userId").apply()
                        appContext.getSystemService(android.app.NotificationManager::class.java).cancelAll()
                        PushRuntime.registration?.cancel()
                        PushRuntime.api = null
                        PushRuntime.userId = null
                        scope.launch { api.logout(); user = null; authPage = AuthPage.Login; status = "" }
                    },
                )
            }
            challenge?.let { pending -> NativeCaptchaDialog { pending.complete(it) } }
        }
    }
}

@Composable
private fun LoadingScreen(label: String) {
    Box(Modifier.fillMaxSize().safeDrawingPadding(), contentAlignment = Alignment.Center) {
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            CircularProgressIndicator(color = colors.primary)
            MobileText(label, color = muted, modifier = Modifier.padding(top = 16.dp))
        }
    }
}


@Composable
private fun NativeShell(api: FreeTalkApi, cache: MediaCache, user: SignedInUser,
    navigation: android.content.Intent?, consumeNavigation: () -> Unit, onLogout: () -> Unit) {
    val nativeContext = LocalContext.current
    val scanComputerLogin = rememberComputerLoginScan(api)
    LaunchedEffect(user.id) { NativeSettingsStore.load(nativeContext, user.id) }
    val appearance = remember(user.id) { NativeAppearance(nativeContext.applicationContext) }
    val appearanceLifecycle = LocalLifecycleOwner.current.lifecycle
    DisposableEffect(appearance) { onDispose { appearance.close() } }
    LaunchedEffect(user.id, appearanceLifecycle) {
        appearanceLifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (true) { appearance.refresh(api); delay(20_000) }
        }
    }
    var page by rememberSaveable { mutableStateOf(0) }
    var profile by remember(user) { mutableStateOf(user) }
    var settingsOpen by remember { mutableStateOf(false) }
    var serviceOpen by remember { mutableStateOf(false) }
    var serviceUnread by remember { mutableStateOf(0) }
    val botRead = remember(user.id) { nativeContext.getSharedPreferences("service-read", android.content.Context.MODE_PRIVATE) }
    val markServiceRead: (List<ServiceEntry>) -> Unit = { entries ->
        val latest = entries.filter { it.author == "bot" }.maxOfOrNull {
            runCatching { java.time.Instant.parse(it.createdAt).toEpochMilli() }.getOrDefault(0)
        } ?: 0
        if (latest > botRead.getLong(user.id, 0)) botRead.edit().putLong(user.id, latest).apply()
        serviceUnread = 0
    }
    var callExpanded by remember { mutableStateOf(true) }
    var callQuality by remember { mutableStateOf("connecting") }
    var data by remember { mutableStateOf<AccountData?>(null) }
    var error by remember { mutableStateOf("") }
    var refreshing by remember { mutableStateOf(true) }
    var roomStatus by remember { mutableStateOf("") }
    var roomId by remember { mutableStateOf<String?>(null) }
    var activeChat by remember { mutableStateOf<ChatSummary?>(null) }
    var incomingCall by remember { mutableStateOf<IncomingCall?>(null) }
    var incomingCallBusy by remember { mutableStateOf(false) }
    var pendingCallInvitees by remember { mutableStateOf<List<String>>(emptyList()) }
    val callStart = remember(user.id) { CallStartGate() }
    var loadRunning by remember { mutableStateOf(false) }
    var loadRequested by remember { mutableStateOf(false) }
    val presence = remember(user.id) { AccountPresence() }
    var chatActionRunning by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val load: () -> Unit = {
        if (loadRunning) loadRequested = true
        else {
          loadRunning = true
          if (data == null) refreshing = true
          scope.launch {
            try {
                do {
                    loadRequested = false
                    runCatching { api.loadAccountData() }
                        .onSuccess {
                            val resolved = presence.snapshot(it)
                            data = resolved
                            activeChat = activeChat?.let { opened -> resolved.chats.firstOrNull { chat -> chat.id == opened.id } ?: opened }
                            error = ""
                        }
                        .onFailure { error = it.message ?: "Не удалось загрузить данные" }
                } while (loadRequested)
            } finally { refreshing = false; loadRunning = false }
          }
        }
        Unit
    }
    val signaling = remember {
        RoomSignaling(nativeContext.applicationContext) { event ->
            when (event) {
                RoomEvent.Connected -> roomStatus = "Сигналинг подключён"
                is RoomEvent.Created -> {
                    callStart.finish()
                    roomId = event.roomId
                    callExpanded = true
                    roomStatus = "Комната создана"
                    val invitees = pendingCallInvitees
                    pendingCallInvitees = emptyList()
                    if (invitees.isNotEmpty()) scope.launch {
                        var lastFailure: Throwable? = null
                        repeat(3) { attempt ->
                            delay(350L + attempt * 450L)
                            val result = runCatching { api.inviteToCall(event.roomId, invitees) }
                            if (result.isSuccess) return@launch
                            lastFailure = result.exceptionOrNull()
                        }
                        error = lastFailure?.message ?: "Не удалось позвонить участникам чата"
                    }
                }
                is RoomEvent.Error -> {
                    callStart.finish()
                    pendingCallInvitees = emptyList()
                    roomStatus = event.message
                    error = event.message
                }
                RoomEvent.Disconnected -> {
                    callStart.finish()
                    pendingCallInvitees = emptyList()
                    roomId = null
                    roomStatus = ""
                    error = "Связь с комнатой потеряна. Создайте новую комнату или войдите снова."
                }
            }
        }
    }
    androidx.compose.runtime.DisposableEffect(signaling) {
        onDispose { callStart.finish(); signaling.dispose() }
    }
    fun connectCall(targetRoom: String? = null, openCurrent: Boolean = false,
        prepare: suspend () -> Pair<String, Boolean> = { checkNotNull(targetRoom) to false }) {
        val active = roomId
        if (active != null) {
            if (active == targetRoom || openCurrent) callExpanded = true
            else error = "Сначала завершите текущий звонок."
            return
        }
        val attempt = callStart.begin(active) ?: return
        roomStatus = "Подключаемся…"
        error = ""
        scope.launch {
            try {
                withTimeout(25_000) {
                    val (code, create) = prepare()
                    // The API refreshes an expired access token before the WebSocket handshake.
                    val token = api.realtimeToken()
                    if (!callStart.current(attempt)) return@withTimeout
                    if (create) signaling.create(code, profile, token)
                    else signaling.join(code, profile, token)
                    attempt.await()
                }
            } catch (_: TimeoutCancellationException) {
                if (callStart.finish(attempt)) {
                    pendingCallInvitees = emptyList()
                    signaling.close()
                    roomStatus = "Не удалось подключиться"
                    error = "Подключение заняло слишком много времени. Повторите попытку."
                }
            } catch (cancelled: CancellationException) {
                if (callStart.finish(attempt)) { pendingCallInvitees = emptyList(); signaling.close() }
                throw cancelled
            } catch (failure: Exception) {
                if (callStart.finish(attempt)) {
                    pendingCallInvitees = emptyList()
                    signaling.close()
                    roomStatus = "Не удалось подключиться"
                    error = failure.message ?: "Не удалось подключиться к звонку"
                }
            }
        }
    }
    LaunchedEffect(user.id) { load() }
    var invitedRoom by remember(user.id) { mutableStateOf<String?>(null) }
    LaunchedEffect(navigation, user.id, data) {
        val intent = navigation ?: return@LaunchedEffect
        val chatId = intent.getStringExtra("trlka.chatId")
        if (chatId != null && intent.getStringExtra("trlka.recipient") == user.id) {
            val snapshot = data ?: return@LaunchedEffect
            snapshot.chats.firstOrNull { it.id == chatId }?.let {
                settingsOpen = false; serviceOpen = false; callExpanded = false
                page = 1; activeChat = it
            }
        } else if (intent.action == android.content.Intent.ACTION_VIEW) {
            intent.dataString?.let(::roomCodeFromLink)?.let { code ->
                if (roomId == code) callExpanded = true else invitedRoom = code
            }
        }
        consumeNavigation()
    }
    invitedRoom?.let { code ->
        AlertDialog(onDismissRequest = { invitedRoom = null },
            title = { MobileText("Приглашение в комнату") },
            text = { MobileText(if (roomId == null) code else "Сначала завершите текущий звонок.") },
            confirmButton = { if (roomId == null) WebTextButton(onClick = {
                invitedRoom = null
                connectCall(code)
            }) { MobileText("Присоединиться") } },
            dismissButton = { WebTextButton(onClick = { invitedRoom = null }) { MobileText("Закрыть") } })
    }
    val notificationContext = LocalContext.current
    androidx.compose.runtime.DisposableEffect(user.id) {
        PushRuntime.api = api
        PushRuntime.userId = user.id
        notificationContext.getSharedPreferences("push", android.content.Context.MODE_PRIVATE).edit().putString("userId", user.id).apply()
        onDispose {
            PushRuntime.registration?.cancel()
            PushRuntime.api = null
            PushRuntime.userId = null
            PushRuntime.visibleChatId = null
        }
    }
    val notifications = remember(user.id) { ChatNotifications(notificationContext) }
    val readingChatId = if (!settingsOpen && !serviceOpen && (roomId == null || !callExpanded)) activeChat?.id else null
    val readingService = serviceOpen && !settingsOpen && (roomId == null || !callExpanded)
    val latestChat by rememberUpdatedState(readingChatId)
    val latestLoad by rememberUpdatedState(load)
    val accountLifecycle = LocalLifecycleOwner.current.lifecycle
    val notificationPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {}
    LaunchedEffect(user.id) {
        if (android.os.Build.VERSION.SDK_INT >= 33) notificationPermission.launch(android.Manifest.permission.POST_NOTIFICATIONS)
    }
    LaunchedEffect(user.id, accountLifecycle, roomId != null) {
        accountLifecycle.repeatOnLifecycle(if (roomId != null) Lifecycle.State.CREATED else Lifecycle.State.STARTED) {
            com.google.firebase.messaging.FirebaseMessaging.getInstance().token.addOnSuccessListener { token ->
                if (PushRuntime.userId == user.id) PushRuntime.syncToken(notificationContext.applicationContext, token)
            }
            chatLiveEvents(api).collect { event ->
                api.applyChatEventToCache(event)
                api.chatEvents.emit(event)
                when (event.optString("type")) {
                    "presence-updated" -> {
                        presence.update(event.optString("userId"), event.optString("status", "offline"))
                        data = data?.let(presence::snapshot)
                        activeChat = activeChat?.let(presence::chat)
                    }
                    "message-created" -> {
                        val chatId = event.optString("chatId")
                        val target = data?.chats?.firstOrNull { it.id == chatId }
                        if (target?.archived != true && target?.muted != true) notifications.show(event, user.id, latestChat)
                        val message = event.optJSONObject("message")
                        if (message != null && target != null) {
                            val incoming = api.parseMessage(message)
                            data = data?.copy(chats = data!!.chats.map { if (it.id != chatId) it else it.copy(
                                lastMessage = incoming.body, lastMessageAt = incoming.createdAt,
                                unreadCount = if (latestChat == chatId || incoming.senderId == user.id) 0 else it.unreadCount + 1,
                            ) })
                        } else latestLoad()
                    }
                    "ready" -> { presence.reconnected(); latestLoad() }
                    "chat-updated", "history-cleared", "friends-updated" -> latestLoad()
                    "chat-removed" -> {
                        val removed = event.optString("chatId")
                        if (activeChat?.id == removed) activeChat = null
                        data = data?.let { account -> account.copy(chats = account.chats.filterNot { it.id == removed }) }
                        latestLoad()
                    }
                    "incoming-call" -> {
                        val inviter = event.optJSONObject("inviter") ?: org.json.JSONObject()
                        incomingCall = IncomingCall(
                            invitationId = event.optString("invitationId"),
                            roomId = event.optString("roomId"),
                            inviterId = inviter.optString("id"),
                            inviterName = inviter.optString("displayName", "Входящий звонок"),
                            inviterAvatarUrl = inviter.optString("avatarUrl").takeIf { it.isNotBlank() },
                            expiresAt = event.optString("expiresAt"),
                        )
                    }
                    "call-invitation-resolved" -> if (event.optString("invitationId") == incomingCall?.invitationId) incomingCall = null
                }
            }
        }
    }
    LaunchedEffect(user.id, accountLifecycle, readingService) {
        accountLifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (true) {
                runCatching { api.serviceMessages() }.onSuccess { entries ->
                    if (readingService) markServiceRead(entries) else {
                        val readAt = botRead.getLong(user.id, 0)
                        serviceUnread = entries.count { it.author == "bot" && runCatching { java.time.Instant.parse(it.createdAt).toEpochMilli() }.getOrDefault(0) > readAt }
                    }
                }
                delay(15_000)
            }
        }
    }
    androidx.compose.runtime.DisposableEffect(readingChatId, accountLifecycle) {
        val observer = androidx.lifecycle.LifecycleEventObserver { _, event ->
            PushRuntime.visibleChatId = if (event == Lifecycle.Event.ON_START || accountLifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) readingChatId else null
        }
        accountLifecycle.addObserver(observer)
        PushRuntime.visibleChatId = if (accountLifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) readingChatId else null
        onDispose { accountLifecycle.removeObserver(observer); PushRuntime.visibleChatId = null }
    }

    Box(Modifier.fillMaxSize()) {
      Column(Modifier.fillMaxSize()) {
        if (roomId != null && !callExpanded) {
            val indicator = when (callQuality) { "good" -> MobileDesign.green; "weak" -> Color(0xFFE6BC62); "poor" -> MobileDesign.red; else -> MobileDesign.muted }
            Row(Modifier.fillMaxWidth().background(indicator.copy(alpha = .15f)).statusBarsPadding()
                .clickable { callExpanded = true }.padding(horizontal = 16.dp, vertical = 10.dp),
                horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically) {
                WebIcon(WebIcons.Call, null, Modifier.size(18.dp), tint = indicator)
                MobileText("Перейти к звонку", Modifier.padding(start = 8.dp), color = indicator, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
            }
        }
        Box(Modifier.weight(1f).then(if (roomId != null && !callExpanded) Modifier.consumeWindowInsets(WindowInsets.statusBars) else Modifier)) {
    if (settingsOpen) AccountSettingsScreen(api, cache, profile, data?.devices.orEmpty(), { settingsOpen = false }, { profile = it }, onLogout, appearance)
    else if (serviceOpen) ServiceBotScreen(api, { serviceOpen = false }, onRead = { if (readingService && accountLifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) markServiceRead(it) })
    else if (activeChat != null) {
        val chat = activeChat!!
        key(chat.id) { NativeChatScreen(
            api, cache, user, chat,
            onBack = { activeChat = null },
            onChanged = load,
            onStartCall = {
                connectCall(openCurrent = true) {
                    val active = api.activeCall(chat.id)
                    if (active != null) active.roomId to false
                    else {
                        val code = generateRoomCode()
                        api.startChatCall(chat.id, code)
                        pendingCallInvitees = chat.members.map { it.id }.filter { it != user.id }
                        code to true
                    }
                }
            },
            onJoinCall = { code -> connectCall(code) },
            reading = readingChatId == chat.id,
        ) }
    }
    else AdaptiveMobileScaffold(page, onScan = scanComputerLogin, onPage = { page = it }) {
        Column(Modifier.fillMaxSize()) {
            AppHeader(profile) { settingsOpen = true }
            if (error.isNotBlank()) ErrorCard(error, load)
            when {
                refreshing && data == null -> LoadingScreen("Загружаем Trlka…")
                page == 0 -> HomePage(
                    user = profile, data = data, roomId = roomId, status = roomStatus,
                    onCreateRoom = {
                        connectCall(openCurrent = true) { generateRoomCode() to true }
                    },
                    onJoinRoom = { rawCode ->
                        val code = normalizeRoomCode(rawCode)
                        connectCall(code)
                    },
                )
                page == 1 -> ChatsPage(profile, data?.chats.orEmpty(), activeChat = { activeChat = it }, onRefresh = load, onService = { serviceOpen = true }, friends = data?.friends.orEmpty(),
                    onNewChat = { friend -> scope.launch { runCatching { api.directChat(friend) }.onSuccess { activeChat = it; load() }.onFailure { error = it.message ?: "Не удалось открыть чат" } } },
                    onCreateGroup = { title, friends -> activeChat = api.createGroup(title, friends, profile); load() },
                    onJoinLink = { link -> connectCall(normalizeRoomCode(link)) },
                    serviceUnread = serviceUnread,
                    onSaved = { if (!chatActionRunning) {
                        chatActionRunning = true
                        scope.launch {
                            try { activeChat = data?.chats?.firstOrNull { it.isSaved } ?: api.savedChat(); load() }
                            catch (e: Exception) { error = e.message ?: "Не удалось открыть избранное" }
                            finally { chatActionRunning = false }
                        }
                    } },
                    onChatAction = { chat, action -> if (!chatActionRunning) {
                        chatActionRunning = true
                        scope.launch {
                            try {
                                api.manageChat(chat, action, user.id)
                                data = data?.copy(chats = api.loadChats())
                                if (action in listOf("delete", "block") && activeChat?.id == chat.id) activeChat = null
                            } catch (e: Exception) { error = e.message ?: "Не удалось выполнить действие" }
                            finally { chatActionRunning = false }
                        }
                    } },
                )
                page == 2 -> FriendsPage(api, profile, data?.friends.orEmpty(), data?.pendingFriends.orEmpty(), load, onChat = { activeChat = it })
                page == 4 -> StoreLockedPage()
                else -> HistoryPage(data?.calls.orEmpty(), data?.devices.orEmpty(), cache)
            }
        }
    }
        }
      }
      if (roomId != null) NativeRoomScreen(profile, roomId!!, roomStatus, signaling, api, data?.chats.orEmpty(), data?.friends.orEmpty(),
        onLeave = { callStart.finish(); pendingCallInvitees = emptyList(); signaling.close(); roomId = null; roomStatus = ""; load() },
        expanded = callExpanded, onMinimize = { callExpanded = false }, onQuality = { callQuality = it },
        onConversationChat = { chatId ->
            fun show(chat: ChatSummary) {
                settingsOpen = false; serviceOpen = false; page = 1; activeChat = chat
                callExpanded = false
            }
            val cached = data?.chats?.firstOrNull { it.id == chatId }
            if (cached != null) show(cached)
            else scope.launch {
                try {
                    // Invitations may arrive before the chat-list snapshot has caught up.
                    val chats = api.loadChats()
                    val target = chats.firstOrNull { it.id == chatId }
                        ?: throw IllegalStateException("Переписка больше недоступна")
                    data = data?.copy(chats = chats)
                    show(target)
                } catch (cancelled: CancellationException) { throw cancelled }
                catch (failure: Exception) { error = failure.message ?: "Не удалось открыть чат" }
            }
        })
    }
    incomingCall?.let { call -> IncomingCallDialog(call, incomingCallBusy, anotherCallActive = roomId != null && roomId != call.roomId, onAccept = {
        if (roomId == call.roomId) { incomingCall = null; callExpanded = true }
        else connectCall(call.roomId) {
            incomingCallBusy = true
            try {
                api.respondToCall(call.invitationId, "accept") to false
            } finally {
                incomingCall = null
                incomingCallBusy = false
            }
        }
    }, onDecline = {
        incomingCallBusy = true
        scope.launch { runCatching { api.respondToCall(call.invitationId, "decline") }; incomingCall = null; incomingCallBusy = false }
    }) }
}

@Composable
internal fun StoreLockedPage() {
    Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(18.dp)) {
        MobileText("Магазин", fontSize = 26.sp, fontWeight = FontWeight.Bold)
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            WebIcon(WebIcons.Lock, null, tint = MobileDesign.muted)
            MobileText("Магазин пока закрыт", color = MobileDesign.muted, fontSize = 14.sp)
        }
    }
}

@Composable
private fun IncomingCallDialog(call: IncomingCall, busy: Boolean, anotherCallActive: Boolean = false, onAccept: () -> Unit, onDecline: () -> Unit) {
    AlertDialog(
        onDismissRequest = {},
        containerColor = MobileDesign.incoming,
        titleContentColor = MobileDesign.text,
        textContentColor = MobileDesign.text,
        title = { MobileText("Входящий звонок") },
        text = {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.size(50.dp).clip(CircleShape).background(Color(0xFF2C416D)), contentAlignment = Alignment.Center) {
                    if (call.inviterAvatarUrl != null) AsyncImage(call.inviterAvatarUrl, call.inviterName, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
                    else MobileText(call.inviterName.take(1).uppercase(), color = colors.primary, fontWeight = FontWeight.Bold)
                }
                Column(Modifier.padding(start = 14.dp)) {
                    MobileText(call.inviterName, localize = false, fontWeight = FontWeight.Bold, fontSize = 18.sp)
                    MobileText("приглашает вас в разговор", color = muted, fontSize = 13.sp)
                    if (anotherCallActive) MobileText("Сначала завершите текущий звонок.", color = muted, fontSize = 12.sp)
                }
            }
        },
        confirmButton = { WebButton(onClick = onAccept, enabled = !busy && !anotherCallActive) { MobileText("Принять") } },
        dismissButton = { WebOutlinedButton(onClick = onDecline, enabled = !busy) { MobileText("Отклонить") } },
    )
}


@Composable
internal fun AppHeader(user: SignedInUser, onSettings: () -> Unit) {
    Row(Modifier.fillMaxWidth().background(MobileDesign.background).padding(horizontal = 16.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
        Image(painterResource(R.drawable.trlka_emblem), null, Modifier.size(28.dp))
        MobileText("TRLKA", fontSize = 18.sp, fontWeight = FontWeight.Bold, modifier = Modifier.weight(1f).padding(start = 8.dp))
        Box(Modifier.size(44.dp).clickable(onClickLabel = "Настройки", onClick = onSettings), contentAlignment = Alignment.Center) { MobileAvatar(user.displayName, user.avatarUrl, 36.dp) }
    }
}

@Composable
private fun ErrorCard(message: String, retry: () -> Unit) {
    Surface(Modifier.fillMaxWidth().padding(bottom = 12.dp), color = Color(0xFF35141E), shape = RoundedCornerShape(14.dp)) {
        Row(Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
            MobileText(message, color = danger, modifier = Modifier.weight(1f))
            WebTextButton(onClick = retry) { MobileText("Повторить") }
        }
    }
}

@Composable
internal fun HomePage(
    user: SignedInUser,
    data: AccountData?,
    roomId: String?,
    status: String,
    onCreateRoom: () -> Unit,
    onJoinRoom: (String) -> Unit,
) {
    var roomCode by remember { mutableStateOf("") }
    val recentCalls = data?.calls.orEmpty().take(4)
    LazyColumn(contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        item {
            Box(
                Modifier.fillMaxWidth().clip(RoundedCornerShape(22.dp))
                    .background(MobileDesign.incoming)
                    .border(1.dp, MobileDesign.stroke, RoundedCornerShape(22.dp)),
            ) {
                Image(
                    painter = painterResource(R.drawable.freetalk_mascot), contentDescription = null,
                    modifier = Modifier.align(Alignment.CenterEnd).size(225.dp).graphicsLayer(alpha = 0.12f, rotationZ = -7f),
                    contentScale = ContentScale.Fit,
                )
                Column(Modifier.padding(horizontal = 20.dp, vertical = 24.dp)) {
                    MobileText(
                        "СТАБИЛЬНАЯ СВЯЗЬ И РАБОТА БЕЗ VPN!", color = MobileDesign.accent,
                        fontSize = 10.sp, fontWeight = FontWeight.Bold, letterSpacing = 1.6.sp,
                    )
                    MobileText(
                        "Добрый вечер,\n${user.displayName}", color = MobileDesign.text, fontSize = 30.sp, lineHeight = 35.4.sp,
                        fontWeight = FontWeight.Bold, letterSpacing = (-1.53).sp, modifier = Modifier.padding(top = 24.dp),
                    )
                    MobileText(
                        "Создайте приватную комнату или войдите по приглашению.",
                        color = MobileDesign.muted, fontSize = 14.sp, lineHeight = 21.sp,
                        modifier = Modifier.fillMaxWidth().padding(top = 18.dp, bottom = 24.dp),
                    )
                    WebButton(
                        onClick = onCreateRoom,
                        modifier = Modifier.fillMaxWidth().heightIn(min = 50.dp),
                    ) {
                        WebIcon(WebIcons.MeetingRoom, null, modifier = Modifier.size(22.dp))
                        MobileText("Создать комнату", fontWeight = FontWeight.SemiBold, fontSize = 15.sp, modifier = Modifier.padding(start = 10.dp))
                    }
                    Row(Modifier.fillMaxWidth().padding(top = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                        WebTextField(
                            roomCode, { roomCode = it }, placeholder = { MobileText("Код или ссылка комнаты", color = MobileDesign.muted) },
                            singleLine = true, modifier = Modifier.weight(1f),
                            shape = RoundedCornerShape(14.dp),
                        )
                        WebIconButton(
                            onClick = { onJoinRoom(roomCode) }, enabled = roomCode.isNotBlank(),
                            modifier = Modifier.padding(start = 8.dp).size(48.dp)
                                .background(MobileDesign.input, CircleShape).border(1.dp, MobileDesign.stroke, CircleShape),
                        ) { WebIcon(WebIcons.ArrowForward, "Войти", Modifier.size(22.dp), tint = if (roomCode.isBlank()) MobileDesign.muted else MobileDesign.accent) }
                    }
                    if (roomId != null) MobileText("Комната: $roomId", color = MobileDesign.accent, modifier = Modifier.padding(top = 12.dp))
                    if (status.isNotBlank()) MobileText(status, color = MobileDesign.muted, fontSize = 13.sp, modifier = Modifier.padding(top = 5.dp))
                }
            }
        }
        item {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.Bottom) {
                Column {
                    MobileText("ВАШИ ЗВОНКИ", color = MobileDesign.accent, fontSize = 10.sp, fontWeight = FontWeight.Bold, letterSpacing = 1.4.sp)
                    MobileText("Недавние комнаты", color = MobileDesign.text, fontSize = 22.sp, fontWeight = FontWeight.Bold, letterSpacing = (-0.6).sp, modifier = Modifier.padding(top = 5.dp))
                }
                MobileText("Последние ${recentCalls.size}", color = MobileDesign.muted, fontSize = 11.sp)
            }
        }
        if (recentCalls.isEmpty()) {
            item { EmptyState("Недавних комнат пока нет", "Создайте первую комнату — она появится здесь") }
        } else {
            items(recentCalls, key = { it.id }) { call ->
                RecentRoomCard(call, user.id, onCreateRoom)
            }
        }
        item { Spacer(Modifier.height(8.dp)) }
    }
}

@Composable
private fun RecentRoomCard(call: CallSummary, currentUserId: String, onCreateAgain: () -> Unit) {
    val others = call.participants.filter { it.userId != currentUserId }
    val visible = (if (others.isNotEmpty()) others else call.participants).take(3)
    val title = when (others.size) {
        0 -> "Приватная комната"
        1 -> "Комната с ${others.first().displayName}"
        else -> "Групповой звонок · ${call.participants.size}"
    }
    Surface(
        Modifier.fillMaxWidth(), color = MobileDesign.incoming, contentColor = MobileDesign.text, shape = RoundedCornerShape(18.dp),
        border = androidx.compose.foundation.BorderStroke(1.dp, MobileDesign.stroke),
    ) {
        Column(Modifier.padding(16.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                // Overlay full-size circles instead of squeezing children into a Row.
                // Reserve the entire stack width so the title never covers an avatar.
                Box(Modifier.width((34 + 22 * (visible.size - 1).coerceAtLeast(0)).dp).height(34.dp)) {
                    visible.forEachIndexed { index, participant ->
                        Box(
                            Modifier.offset(x = (index * 22).dp).size(34.dp).clip(CircleShape)
                                .background(Color(0xFF2C416D)),
                            contentAlignment = Alignment.Center,
                        ) {
                            if (participant.avatarUrl != null) {
                                AsyncImage(
                                    model = participant.avatarUrl, contentDescription = participant.displayName,
                                    contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize(),
                                )
                            } else MobileText(participant.displayName.take(1).uppercase(), color = Color.White, fontWeight = FontWeight.Bold)
                        }
                    }
                }
                Column(Modifier.weight(1f).padding(start = 13.dp)) {
                    MobileText(title, fontSize = 17.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    MobileText("${formatCallDate(call.startedAt)} · ${formatDuration(call.durationSeconds)}", color = muted, fontSize = 11.sp)
                }
            }
            WebOutlinedButton(
                onClick = onCreateAgain, modifier = Modifier.fillMaxWidth().padding(top = 12.dp).heightIn(min = 48.dp),
            ) {
                WebIcon(WebIcons.Call, null, modifier = Modifier.size(22.dp))
                MobileText("Создать снова", fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(start = 8.dp))
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class, androidx.compose.foundation.ExperimentalFoundationApi::class)
@Composable
internal fun ChatsPage(user: SignedInUser, chats: List<ChatSummary>, activeChat: (ChatSummary) -> Unit, onRefresh: () -> Unit, onService: () -> Unit,
    friends: List<FriendSummary> = emptyList(), onNewChat: (FriendSummary) -> Unit = {}, onJoinLink: (String) -> Unit = {},
    onCreateGroup: suspend (String, List<FriendSummary>) -> Unit = { _, _ -> },
    onSaved: () -> Unit = {}, onChatAction: (ChatSummary, String) -> Unit = { _, _ -> }, serviceUnread: Int = 0) {
    var query by remember { mutableStateOf("") }
    var create by remember { mutableStateOf(false) }
    var invite by remember { mutableStateOf(false) }
    var inviteCode by remember { mutableStateOf("") }
    var archived by remember { mutableStateOf(false) }
    var target by remember { mutableStateOf<ChatSummary?>(null) }
    var confirm by remember { mutableStateOf<Pair<ChatSummary, String>?>(null) }
    val shown = chats.filter { !it.isSaved && it.archived == archived && it.displayTitle(user.id).contains(query, true) }
        .sortedWith(compareByDescending<ChatSummary> { it.pinned }.thenByDescending { it.lastMessageAt.orEmpty() })
    Column(Modifier.padding(horizontal = 14.dp)) {
        Row(Modifier.fillMaxWidth().padding(vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
            MobileText(if (archived) "Архив" else "Чаты", fontSize = 26.sp, fontWeight = FontWeight.Bold, modifier = Modifier.weight(1f))
            WebIconButton(onClick = { archived = !archived }, modifier = Modifier.size(34.dp).border(1.dp, MobileDesign.stroke, RoundedCornerShape(14.dp))) { WebIcon(WebIcons.Archive, "Архив", tint = if (archived) MobileDesign.accent else MobileDesign.muted) }
            Spacer(Modifier.width(5.dp))
            WebIconButton(onClick = onSaved, modifier = Modifier.size(34.dp).border(1.dp, MobileDesign.stroke, RoundedCornerShape(14.dp))) { WebIcon(WebIcons.Bookmark, "Избранное") }
            Spacer(Modifier.width(5.dp))
            WebIconButton(onClick = { create = true }, modifier = Modifier.size(34.dp).border(1.dp, MobileDesign.stroke, RoundedCornerShape(14.dp))) { WebIcon(WebIcons.Add, "Новый чат") }
        }
        Row(Modifier.fillMaxWidth().border(1.dp, MobileDesign.stroke.copy(alpha = .6f), RoundedCornerShape(16.dp)).padding(5.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            MobileSearch(query, { query = it }, "Поиск по чатам", Modifier.weight(1f))
            WebIconButton(onClick = { invite = true }, modifier = Modifier.size(48.dp).background(MobileDesign.incoming, RoundedCornerShape(12.dp)).border(1.dp, MobileDesign.stroke, RoundedCornerShape(12.dp))) { WebIcon(WebIcons.Link, "Войти по приглашению") }
        }
        LazyColumn(Modifier.padding(top = 12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            if (!archived && "TRLKA".contains(query, true)) item {
                Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(MobileDesign.input).clickable(onClick = onService).padding(horizontal = 10.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                    MobileAvatar("TRLKA", null, 42.dp, bot = true)
                    Column(Modifier.weight(1f).padding(start = 16.dp)) { MobileText("TRLKA", fontSize = 13.sp, fontWeight = FontWeight.SemiBold); MobileText("Уведомления и помощь", fontSize = 11.sp, color = MobileDesign.muted) }
                    if (serviceUnread > 0) androidx.compose.material3.Badge { MobileText(serviceUnread.coerceAtMost(99).toString(), localize = false) }
                }
            }
            items(shown, key = { it.id }) { chat ->
                Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(MobileDesign.input).combinedClickable(onClick = { activeChat(chat) }, onLongClick = { target = chat }).padding(horizontal = 10.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                    val member = chat.members.firstOrNull { it.id != user.id }
                    PresenceAvatar(chat.displayTitle(user.id), chat.avatarUrl ?: member?.avatarUrl, 42.dp,
                        member?.presence?.takeIf { chat.type == "direct" && !chat.isSaved })
                    Column(Modifier.weight(1f).padding(start = 16.dp)) {
                        MobileText(chat.displayTitle(user.id), localize = chat.isSaved, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        MobileText(chat.lastMessage ?: "Сообщений пока нет", fontSize = 11.sp, color = MobileDesign.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        MobileText(mobileMessageTime(chat.lastMessageAt.orEmpty()), fontSize = 10.sp, color = muted)
                        if (chat.unreadCount > 0) androidx.compose.material3.Badge { MobileText(chat.unreadCount.coerceAtMost(99).toString()) }
                        else if (chat.pinned) WebIcon(WebIcons.PushPin, "Закреплён", Modifier.size(13.dp), tint = MobileDesign.muted)
                    }
                }
            }
        }
    }
    target?.let { chat -> ModalBottomSheet(onDismissRequest = { target = null }, containerColor = MobileDesign.canvas) {
        Column(Modifier.fillMaxWidth().padding(20.dp)) {
            MobileText(chat.displayTitle(user.id), localize = chat.isSaved, fontSize = 20.sp, fontWeight = FontWeight.Bold)
            listOf("archive" to if (chat.archived) "Вернуть из архива" else "В архив",
                "pin" to if (chat.pinned) "Открепить" else "Закрепить",
                "mute" to if (chat.muted) "Включить уведомления" else "Отключить уведомления",
                "delete" to if (chat.type == "group") "Покинуть группу" else "Удалить чат",
            ).plus(if (chat.type == "direct") listOf("block" to "Заблокировать") else emptyList()).forEach { (action, label) ->
                WebTextButton(onClick = {
                    target = null
                    if (action in listOf("delete", "block")) confirm = chat to action else onChatAction(chat, action)
                }, modifier = Modifier.fillMaxWidth()) { MobileText(label, color = if (action in listOf("delete", "block")) MobileDesign.red else MobileDesign.accent) }
            }
        }
    } }
    confirm?.let { (chat, action) -> AlertDialog(onDismissRequest = { confirm = null },
        title = { MobileText(if (action == "block") "Заблокировать пользователя?" else if (chat.type == "group") "Покинуть группу?" else "Удалить чат?") },
        text = { MobileText(chat.displayTitle(user.id)) },
        confirmButton = { WebTextButton(onClick = { confirm = null; onChatAction(chat, action) }) { MobileText("Подтвердить", color = MobileDesign.red) } },
        dismissButton = { WebTextButton(onClick = { confirm = null }) { MobileText("Отмена") } },
    ) }
    if (create) NewChatSheet(friends, onDismiss = { create = false }, onDirect = { create = false; onNewChat(it) }, onGroup = onCreateGroup)
    if (invite) AlertDialog(onDismissRequest = { invite = false }, title = { MobileText("Войти по приглашению") },
        text = { WebTextField(inviteCode, { inviteCode = it }, label = { MobileText("Код или ссылка комнаты") }) },
        confirmButton = { WebTextButton(enabled = inviteCode.isNotBlank(), onClick = { invite = false; onJoinLink(inviteCode) }) { MobileText("Войти") } },
        dismissButton = { WebTextButton(onClick = { invite = false }) { MobileText("Отмена") } })
}

@Composable
internal fun FriendsPage(api: FreeTalkApi, user: SignedInUser, friends: List<FriendSummary>, pending: List<FriendRequestSummary>, onRefresh: () -> Unit, onChat: (ChatSummary) -> Unit) {
    var username by remember { mutableStateOf("") }
    var busyId by remember { mutableStateOf<String?>(null) }
    var feedback by remember { mutableStateOf("") }
    val scope = rememberCoroutineScope()
    val incoming = pending.filter { it.recipientId == user.id }
    Column(Modifier.padding(horizontal = 16.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) { MobileText("Друзья", fontSize = 26.sp, fontWeight = FontWeight.Bold); if (incoming.isNotEmpty()) MobileText("Новых запросов: ${incoming.size}", color = MobileDesign.accent) }
            WebTextButton(onClick = onRefresh) { MobileText("Обновить") }
        }
        Row(Modifier.fillMaxWidth().padding(bottom = 10.dp), verticalAlignment = Alignment.CenterVertically) {
            WebTextField(username, { username = it.take(32) }, modifier = Modifier.weight(1f), singleLine = true, placeholder = { MobileText("Ник пользователя") }, prefix = { MobileText("@") })
            WebButton(onClick = {
                val value = username
                busyId = "send"
                scope.launch {
                    runCatching { api.sendFriendRequest(value) }.onSuccess { feedback = "Заявка отправлена"; username = ""; onRefresh() }.onFailure { feedback = it.message ?: "Не удалось отправить заявку" }
                    busyId = null
                }
            }, enabled = username.isNotBlank() && busyId == null, modifier = Modifier.padding(start = 8.dp)) { WebIcon(WebIcons.PersonAdd, null) }
        }
        if (feedback.isNotBlank()) MobileText(feedback, color = MobileDesign.accent, fontSize = 12.sp, modifier = Modifier.padding(bottom = 8.dp))
        LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp), contentPadding = PaddingValues(bottom = 18.dp)) {
            if (incoming.isNotEmpty()) item { SectionTitle("Входящие заявки") }
            items(incoming, key = { "request:${it.id}" }) { request ->
                Surface(Modifier.fillMaxWidth(), color = MobileDesign.incoming, contentColor = MobileDesign.text,
                    shape = RoundedCornerShape(18.dp), border = androidx.compose.foundation.BorderStroke(1.dp, MobileDesign.stroke)) {
                    Column(Modifier.padding(14.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Box(Modifier.size(44.dp).clip(CircleShape).background(Color(0xFF2C416D)), contentAlignment = Alignment.Center) {
                                if (request.avatarUrl != null) AsyncImage(request.avatarUrl, request.displayName, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
                                else MobileText(request.displayName.take(1).uppercase(), color = colors.primary)
                            }
                            Column(Modifier.padding(start = 12.dp)) { MobileText(request.displayName, localize = false, fontWeight = FontWeight.Bold); MobileText("@${request.username}", color = muted, fontSize = 12.sp) }
                        }
                        Row(Modifier.fillMaxWidth().padding(top = 12.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            WebButton(onClick = { busyId = request.id; scope.launch { runCatching { api.respondFriendRequest(request.id, "accept") }.onSuccess { onRefresh() }.onFailure { feedback = it.message ?: "Заявка недоступна" }; busyId = null } }, enabled = busyId == null, modifier = Modifier.weight(1f)) { MobileText("Принять") }
                            WebOutlinedButton(onClick = { busyId = request.id; scope.launch { runCatching { api.respondFriendRequest(request.id, "decline") }.onSuccess { onRefresh() }.onFailure { feedback = it.message ?: "Заявка недоступна" }; busyId = null } }, enabled = busyId == null, modifier = Modifier.weight(1f)) { MobileText("Отклонить") }
                        }
                    }
                }
            }
            item { SectionTitle("Ваши друзья") }
            if (friends.isEmpty()) item { EmptyState("Список пуст", "Добавленные друзья появятся здесь") }
            items(friends, key = { it.id }) { friend ->
                val online = normalizePresence(friend.presence) == "online"
                ListCard(
                    friend.displayName, "@${friend.username}",
                    friend.displayName.take(1), imageUrl = friend.avatarUrl, online = online,
                    subtitleSuffix = presenceLabel(friend.presence),
                ) { scope.launch { runCatching { api.directChat(friend) }.onSuccess(onChat).onFailure { feedback = it.message ?: "Не удалось открыть чат" } } }
            }
        }
    }
}

@Composable
internal fun HistoryPage(calls: List<CallSummary>, devices: List<AccountDevice>, cache: MediaCache) {
    var cacheBytes by remember { mutableLongStateOf(0) }
    val cacheScope = rememberCoroutineScope()
    LaunchedEffect(cache) { cacheBytes = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) { cache.sizeBytes() } }
    LazyColumn(contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        item { MobileText("История", fontSize = 26.sp, fontWeight = FontWeight.Bold) }
        if (calls.isEmpty()) item { EmptyState("Звонков пока нет", "Завершённые разговоры появятся здесь") }
        items(calls, key = { it.id }) { call ->
            ListCard(
                call.participants.joinToString { it.displayName }.ifBlank { "Звонок" },
                formatDuration(call.durationSeconds), "☎",
                imageUrl = call.participants.firstOrNull()?.avatarUrl,
            )
        }
        item { SectionTitle("Устройства (${devices.size})") }
        items(devices, key = { it.id }) { device ->
            ListCard(if (device.current) "Это устройство" else device.userAgent.take(42), if (device.current) "Текущая сессия" else "Подключено к аккаунту", "▣", online = device.current)
        }
        item {
            SectionTitle("Хранилище")
            Surface(Modifier.fillMaxWidth(), color = MobileDesign.incoming, contentColor = MobileDesign.text, shape = RoundedCornerShape(16.dp)) {
                Column(Modifier.padding(16.dp)) {
                    MobileText("Кэш изображений: ${formatBytes(cacheBytes)}", fontWeight = FontWeight.SemiBold)
                    MobileText("Лимит 384 МБ. Старые файлы удаляются автоматически.", color = muted, fontSize = 13.sp)
                    WebOutlinedButton(onClick = { cacheScope.launch { kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) { cache.clear() }; cacheBytes = 0 } }, modifier = Modifier.padding(top = 10.dp)) { MobileText("Очистить кэш") }
                }
            }
        }
    }
}


@Composable
private fun ListCard(
    title: String,
    subtitle: String,
    initial: String,
    imageUrl: String? = null,
    online: Boolean = false,
    subtitleSuffix: String? = null,
    onClick: (() -> Unit)? = null,
) {
    val modifier = if (onClick != null) Modifier.fillMaxWidth().clickable(onClick = onClick) else Modifier.fillMaxWidth()
    Surface(modifier, color = MobileDesign.incoming, contentColor = MobileDesign.text, shape = RoundedCornerShape(16.dp)) {
        Row(Modifier.padding(13.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(
                Modifier.size(46.dp).clip(CircleShape).background(Color(0xFF2C416D))
                    .border(1.dp, Color(0x553D9CAB), CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                if (imageUrl != null) {
                    AsyncImage(model = imageUrl, contentDescription = title, contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize())
                } else MobileText(initial, color = colors.primary, fontWeight = FontWeight.Bold)
            }
            Column(Modifier.weight(1f).padding(start = 12.dp)) {
                MobileText(title, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Row {
                    MobileText(subtitle, Modifier.weight(1f, fill = false), color = if (online) good else muted, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    if (subtitleSuffix != null) {
                        MobileText(" · ", color = muted, fontSize = 13.sp)
                        MobileText(subtitleSuffix, color = if (online) good else muted, fontSize = 13.sp, maxLines = 1)
                    }
                }
            }
        }
    }
}

@Composable
private fun EmptyState(title: String, subtitle: String) {
    Box(Modifier.fillMaxWidth().padding(vertical = 30.dp), contentAlignment = Alignment.Center) {
        Column(horizontalAlignment = Alignment.CenterHorizontally) { MobileText(title, fontWeight = FontWeight.Bold); MobileText(subtitle, color = muted, fontSize = 13.sp) }
    }
}

@Composable
private fun SectionTitle(title: String) {
    MobileText(title.uppercase(), color = muted, fontSize = 12.sp, fontWeight = FontWeight.Bold, modifier = Modifier.padding(top = 18.dp, bottom = 4.dp))
    HorizontalDivider(color = MobileDesign.stroke)
}

private fun generateRoomCode(): String {
    val alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    val random = SecureRandom()
    return buildString { repeat(12) { append(alphabet[random.nextInt(alphabet.length)]) } }
}

private fun normalizeRoomCode(value: String): String = roomCodeFromLink(value) ?: value.trim().uppercase()

private fun formatCallDate(value: String): String = runCatching {
    OffsetDateTime.parse(value).format(DateTimeFormatter.ofPattern("dd MMM", Locale.forLanguageTag("ru"))).trimEnd('.')
}.getOrDefault("Недавно")

private fun formatDuration(seconds: Int): String = if (seconds < 60) "$seconds сек" else "${seconds / 60} мин"
private fun formatBytes(bytes: Long): String = if (bytes < 1024 * 1024) "${bytes / 1024} КБ" else "%.1f МБ".format(bytes / 1024.0 / 1024.0)
