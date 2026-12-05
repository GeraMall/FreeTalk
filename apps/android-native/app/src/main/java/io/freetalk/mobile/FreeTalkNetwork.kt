package io.freetalk.mobile

import kotlinx.coroutines.Dispatchers
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.runtime.mutableStateOf
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.MultipartBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.TimeUnit

data class SignedInUser(
    val id: String,
    val username: String,
    val displayName: String,
    val email: String = "",
    val avatarUrl: String? = null,
    val bio: String = "",
    val coverUrl: String? = null,
    val emailVerified: Boolean = false,
    val registeredAt: String = "",
    val canAccessStore: Boolean = false,
)
data class SignedInSession(val user: SignedInUser, val accessToken: String, val refreshToken: String)
data class ChatMember(val id: String, val displayName: String, val avatarUrl: String?, val username: String = "", val presence: String = "offline")
data class ChatSummary(
    val id: String,
    val type: String,
    val title: String?,
    val members: List<ChatMember>,
    val lastMessage: String?,
    val lastMessageAt: String?,
    val avatarUrl: String?,
    val archived: Boolean = false,
    val muted: Boolean = false,
    val pinned: Boolean = false,
    val isSaved: Boolean = false,
    val unreadCount: Int = 0,
) {
    fun displayTitle(currentUserId: String): String = if (isSaved) "Избранное" else title?.takeIf { it.isNotBlank() }
        ?: members.firstOrNull { it.id != currentUserId }?.displayName
        ?: "Чат"
}
data class FriendSummary(val id: String, val username: String, val displayName: String, val avatarUrl: String?, val presence: String)
data class FriendRequestSummary(
    val id: String,
    val senderId: String,
    val recipientId: String,
    val profileId: String,
    val username: String,
    val displayName: String,
    val avatarUrl: String?,
    val presence: String,
)
data class ActiveCall(
    val roomId: String,
    val chatId: String?,
    val title: String,
    val memberIds: List<String>,
    val participants: List<CallParticipant>,
)
data class IncomingCall(
    val invitationId: String,
    val roomId: String,
    val inviterId: String,
    val inviterName: String,
    val inviterAvatarUrl: String?,
    val expiresAt: String,
)
data class CallParticipant(val userId: String?, val displayName: String, val avatarUrl: String?)
data class CallSummary(
    val id: String,
    val roomId: String,
    val startedAt: String,
    val durationSeconds: Int,
    val participants: List<CallParticipant>,
)
data class ChatMessage(
    val id: String, val body: String, val senderId: String?, val senderName: String, val createdAt: String,
    val kind: String = "text", val avatarUrl: String? = null, val expiresAt: String? = null,
    val width: Int = 0, val height: Int = 0,
    val filename: String = "", val mime: String = "application/octet-stream", val size: Long = 0,
    val reactions: List<ChatReaction> = emptyList(), val reply: String? = null, val deleted: Boolean = false,
    val gif: ChatGif? = null, val callRoomId: String? = null, val callEnded: Boolean = false,
)
internal data class ChatPage(val messages: List<ChatMessage>, val hasMore: Boolean)
internal fun ChatMessage.updatedBy(event: JSONObject): ChatMessage {
    val metadata = event.optJSONObject("metadata")
    return copy(body = event.optString("body", body),
        callRoomId = metadata?.nullableString("roomId") ?: callRoomId,
        callEnded = metadata?.optBoolean("ended", callEnded) ?: callEnded)
}
data class ChatReaction(val emoji: String, val count: Int, val mine: Boolean)
data class AccountDevice(val id: String, val current: Boolean, val userAgent: String, val lastActiveAt: String)
data class AccountData(
    val chats: List<ChatSummary>,
    val friends: List<FriendSummary>,
    val pendingFriends: List<FriendRequestSummary>,
    val calls: List<CallSummary>,
    val devices: List<AccountDevice>,
)

class ApiException(val code: String, message: String, val status: Int, val retryAfterSeconds: Int? = null) : IllegalStateException(message)

internal data class ServiceEntry(val id: String, val body: String, val author: String, val createdAt: String)

class FreeTalkApi internal constructor(private val sessions: RefreshTokenStore, private val servers: ServerEndpoints) {
    constructor(sessions: SessionStore) : this(sessions, androidServers)
    private val linkPreviews = LinkedHashMap<String, JSONObject?>()
    suspend fun videoPreview(url: String): JSONObject? {
        synchronized(linkPreviews) { if (linkPreviews.containsKey(url)) return linkPreviews[url] }
        val result = authorizedJson("/v1/link-preview?url=" + java.net.URLEncoder.encode(url, "UTF-8")).optJSONObject("preview")
        synchronized(linkPreviews) {
            linkPreviews[url] = result
            while (linkPreviews.size > 100) linkPreviews.remove(linkPreviews.keys.first())
        }
        return result
    }
    suspend fun previewImage(key: String): ByteArray = withContext(Dispatchers.IO) {
        require(Regex("^[a-f0-9]{64}$").matches(key))
        val token = accessToken ?: error("Требуется вход")
        fun fetch(bearer: String): ByteArray = servers.execute("/v1/link-preview/image/$key") { it.header("Authorization", "Bearer $bearer").build() }.use { response ->
            if (!response.isSuccessful) throw ApiException("PREVIEW_FAILED", "Обложка недоступна", response.code)
            val body = response.body ?: error("Обложка недоступна")
            require(body.contentType()?.type == "image")
            val output = java.io.ByteArrayOutputStream()
            body.byteStream().use { copyBounded(it, output, 2L * 1024 * 1024) }
            output.toByteArray()
        }
        try { fetch(token) } catch (error: ApiException) {
            if (error.status != 401) throw error
            refreshMutex.withLock { if (accessToken == token) refresh(sessions.readRefreshToken() ?: throw error) }
            fetch(accessToken ?: throw error)
        }
    }
    private val messagesCache = linkedMapOf<String, List<ChatMessage>>()
    private val profileCache = linkedMapOf<String, SignedInUser>()
    internal var cachedServiceMessages by mutableStateOf<List<ServiceEntry>?>(null); private set
    @Synchronized fun cachedMessages(chatId: String): List<ChatMessage>? = messagesCache[chatId]
    @Synchronized internal fun applyChatEventToCache(event: JSONObject) {
        val chatId = event.optString("chatId")
        val current = messagesCache[chatId] ?: return
        val id = event.optString("messageId")
        when (event.optString("type")) {
            "chat-removed", "history-cleared" -> messagesCache.remove(chatId)
            "message-deleted" -> rememberMessages(chatId, current.filterNot { it.id == id })
            "message-created" -> event.optJSONObject("message")?.let {
                rememberMessages(chatId, (current + parseMessage(it)).distinctBy { message -> message.id })
            }
            "message-reactions-updated" -> rememberMessages(chatId, current.map {
                if (it.id == id) it.copy(reactions = parseReactions(event.optJSONArray("reactions"))) else it
            })
            "message-updated" -> rememberMessages(chatId, current.map { if (it.id == id) it.updatedBy(event) else it })
        }
    }
    @Synchronized private fun rememberMessages(chatId: String, messages: List<ChatMessage>): List<ChatMessage> {
        messagesCache.remove(chatId)
        messagesCache[chatId] = messages.takeLast(200)
        while (messagesCache.size > 12) messagesCache.remove(messagesCache.keys.first())
        return messages
    }
    val chatEvents = kotlinx.coroutines.flow.MutableSharedFlow<JSONObject>(extraBufferCapacity = 64)
    suspend fun realtimeToken(): String {
        authorizedJson("/v1/me")
        return accessToken ?: error("Требуется вход")
    }
    private val jsonType = "application/json; charset=utf-8".toMediaType()
    private val refreshMutex = Mutex()
    private val sessionLock = Any()
    private var sessionGeneration = 0L
    @Volatile
    var accessToken: String? = null
        private set
    private var currentUserId: String? = null

    suspend fun restore(): SignedInUser? {
        val refreshToken = sessions.readRefreshToken() ?: return null
        return try {
            refresh(refreshToken)
            parseUser(authorizedJson("/v1/me").getJSONObject("user")).also { currentUserId = it.id }
        } catch (error: ApiException) {
            if (error.status !in listOf(401, 403)) throw error
            clearSession()
            null
        }
    }

    suspend fun login(login: String, password: String, captchaToken: String? = null): SignedInSession =
        acceptSession(publicJson("/v1/auth/login", JSONObject().put("login", login).put("password", password).putOpt("captchaToken", captchaToken)))

    suspend fun register(email: String, username: String, displayName: String, password: String, birthDate: String, legalVersion: String, captchaToken: String? = null) {
        publicJson(
            "/v1/auth/register",
            JSONObject().put("email", email.trim().lowercase())
                .put("username", username.trim().removePrefix("@").lowercase())
                .put("displayName", displayName.trim()).put("password", password).put("birthDate", birthDate)
                .put("acceptedTerms", true).put("acceptedPrivacy", true).put("legalVersion", legalVersion)
                .putOpt("captchaToken", captchaToken),
        )
    }

    suspend fun verifyEmail(email: String, code: String): SignedInSession = acceptSession(
        publicJson(
            "/v1/auth/verify-email",
            JSONObject().put("email", email.trim().lowercase()).put("code", code.trim()),
        ),
    )

    suspend fun resendVerification(email: String) {
        publicJson("/v1/auth/resend-verification", JSONObject().put("email", email.trim().lowercase()))
    }

    suspend fun logout() {
        runCatching { authorizedJson("/v1/auth/logout", "POST", JSONObject()) }
        clearSession()
    }

    suspend fun registerPushToken(token: String) {
        authorizedJson("/v1/me/push-token", "POST", JSONObject().put("token", token))
    }

    suspend fun loadAccountData(): AccountData = withContext(Dispatchers.IO) {
        val chatsJson = authorizedJson("/v1/chats").optJSONArray("chats") ?: JSONArray()
        val friendsJson = authorizedJson("/v1/friends")
        val historyJson = authorizedJson("/v1/history").optJSONArray("calls") ?: JSONArray()
        val devicesJson = authorizedJson("/v1/me/sessions").optJSONArray("sessions") ?: JSONArray()
        AccountData(
            chats = chatsJson.objects().map(::parseChat),
            friends = (friendsJson.optJSONArray("friends") ?: JSONArray()).objects().map(::parseFriend),
            pendingFriends = (friendsJson.optJSONArray("pending") ?: JSONArray()).objects().map(::parseFriendRequest),
            calls = historyJson.objects().map(::parseCall),
            devices = devicesJson.objects().map {
                AccountDevice(it.optString("id"), it.optBoolean("current"), it.optString("userAgent", "Android"), it.optString("lastActiveAt"))
            },
        )
    }

    internal suspend fun loadMessages(chatId: String, before: String? = null): ChatPage {
        UUID.fromString(chatId)
        val query = before?.let { "?before=" + java.net.URLEncoder.encode(it, "UTF-8") }.orEmpty()
        val result = authorizedJson("/v1/chats/$chatId/messages$query")
        val messages = result.getJSONArray("messages").objects().map(::parseMessage)
        if (before == null) rememberMessages(chatId, messages)
        return ChatPage(messages, result.optBoolean("hasMore") && messages.isNotEmpty())
    }

    suspend fun sendMessage(chatId: String, body: String, replyTo: String? = null): ChatMessage {
        val json = authorizedJson("/v1/chats/$chatId/messages", "POST", JSONObject().put("body", body.trim()).apply { replyTo?.let { put("replyToMessageId", it) } })
        val sent = parseMessage(json.getJSONObject("message"))
        rememberMessages(chatId, (cachedMessages(chatId).orEmpty() + sent).distinctBy { it.id })
        return sent
    }

    suspend fun loadChats(): List<ChatSummary> =
        (authorizedJson("/v1/chats").optJSONArray("chats") ?: JSONArray()).objects().map(::parseChat)

    suspend fun savedChat(): ChatSummary {
        val id = authorizedJson("/v1/chats/saved", "POST", JSONObject()).getJSONObject("chat").getString("id")
        return loadChats().first { it.id == id }
    }

    suspend fun editMessage(messageId: String, body: String) { UUID.fromString(messageId); authorizedJson("/v1/messages/$messageId", "PATCH", JSONObject().put("body", body)) }
    suspend fun deleteMessage(messageId: String) { UUID.fromString(messageId); authorizedJson("/v1/messages/$messageId", "DELETE") }
    suspend fun react(messageId: String, emoji: String, remove: Boolean): List<ChatReaction> {
        UUID.fromString(messageId)
        val result = authorizedJson("/v1/messages/$messageId/reactions", "PUT", JSONObject().put("emoji", emoji).put("remove", remove))
        return parseReactions(result.getJSONArray("reactions"))
    }
    suspend fun forward(messageId: String, chatId: String) {
        UUID.fromString(messageId); UUID.fromString(chatId)
        authorizedJson("/v1/chats/$chatId/messages/forward", "POST", JSONObject().put("sourceMessageId", messageId))
    }
    suspend fun typing(chatId: String, active: Boolean) { UUID.fromString(chatId); authorizedJson("/v1/chats/$chatId/typing", "POST", JSONObject().put("active", active)) }
    suspend fun markRead(chatId: String, ids: List<String>) {
        UUID.fromString(chatId); if (ids.isEmpty()) return
        authorizedJson("/v1/chats/$chatId/reads", "POST", JSONObject().put("ids", JSONArray(ids.take(50))))
    }
    suspend fun readers(chatId: String, messageId: String): List<ChatReader> {
        UUID.fromString(chatId); UUID.fromString(messageId)
        return (authorizedJson("/v1/chats/$chatId/messages/$messageId/readers").optJSONArray("readers") ?: JSONArray()).objects().map {
            ChatReader(it.nullableString("name") ?: it.optString("username"), it.nullableString("avatarUrl"), it.optString("readAt"))
        }
    }

    suspend fun uploadAttachment(chatId: String, file: java.io.File, name: String, mime: String, image: Boolean, caption: String, replyTo: String? = null): ChatMessage = withContext(Dispatchers.IO) {
        UUID.fromString(chatId)
        val query = okhttp3.HttpUrl.Builder().scheme("https").host("unused.invalid").apply {
            if (caption.isNotBlank()) addQueryParameter("caption", caption.take(1000))
            replyTo?.let { addQueryParameter("replyToMessageId", it) }
        }.build().encodedQuery?.let { "?$it" }.orEmpty()
        val form = MultipartBody.Builder().setType(MultipartBody.FORM)
            .addFormDataPart(if (image) "image" else "file", name, file.asRequestBody(mime.toMediaType())).build()
        val result = authorizedUpload("/v1/chats/$chatId/${if (image) "images" else "files"}$query", form)
        parseMessage(result.getJSONObject("message"))
    }

    suspend fun saveAttachment(messageId: String, output: java.io.OutputStream) = withContext(Dispatchers.IO) {
        UUID.fromString(messageId)
        val path = "/v1/messages/$messageId/file"
        val token = accessToken ?: throw ApiException("UNAUTHORIZED", "Требуется вход", 401)
        fun download(bearer: String) = servers.execute(path) { it.header("Authorization", "Bearer $bearer").build() }.use {
            if (!it.isSuccessful) throw ApiException("FILE_FAILED", "Не удалось скачать файл (${it.code})", it.code)
            it.body?.byteStream()?.use { source -> copyBounded(source, output, 30L * 1024 * 1024) } ?: error("Пустой файл")
        }
        // Retry only an authentication rejection, before any bytes reached the destination.
        // A failed/partial transfer must never be appended a second time to the SAF stream.
        try { download(token) } catch (error: ApiException) {
            if (error.status != 401) throw error
            refreshMutex.withLock { if (accessToken == token) refresh(sessions.readRefreshToken() ?: throw error) }
            download(accessToken ?: throw error)
        }
    }

    private suspend fun authorizedUpload(path: String, body: okhttp3.RequestBody): JSONObject {
        val token = accessToken ?: throw ApiException("UNAUTHORIZED", "Требуется вход", 401)
        return try { execute(path) { it.header("Authorization", "Bearer $token").post(body).build() } }
        catch (error: ApiException) {
            if (error.status != 401) throw error
            refreshMutex.withLock { if (accessToken == token) refresh(sessions.readRefreshToken() ?: throw error) }
            execute(path) { it.header("Authorization", "Bearer ${accessToken ?: throw error}").post(body).build() }
        }
    }

    internal suspend fun gifFavorites(): List<ChatGif> =
        authorizedJson("/v1/gifs/favorites").getJSONArray("gifs").objects().mapNotNull(::parseChatGif)

    internal suspend fun favoriteGif(messageId: String) {
        UUID.fromString(messageId)
        authorizedJson("/v1/gifs/favorites", "POST", JSONObject().put("messageId", messageId))
    }

    internal suspend fun sendGif(chatId: String, gif: ChatGif, replyTo: String?): ChatMessage {
        UUID.fromString(chatId)
        val input = gif.assetId?.let { JSONObject().put("assetId", it) } ?: JSONObject(gif.metadata)
        replyTo?.let { input.put("replyToMessageId", it) }
        return parseMessage(authorizedJson("/v1/chats/$chatId/gifs", "POST", input).getJSONObject("message"))
    }

    internal suspend fun uploadGif(file: java.io.File, name: String, thumbnail: ByteArray): ChatGif {
        val form = MultipartBody.Builder().setType(MultipartBody.FORM)
            .addFormDataPart("gif", name, file.asRequestBody("image/gif".toMediaType()))
            .addFormDataPart("thumbnail", "preview.png", thumbnail.toRequestBody("image/png".toMediaType())).build()
        return parseChatGif(authorizedUpload("/v1/gifs/uploads", form).getJSONObject("gif")) ?: error("Некорректный GIF")
    }

    suspend fun manageChat(chat: ChatSummary, action: String, currentUserId: String) {
        require(!chat.isSaved)
        UUID.fromString(chat.id)
        when (action) {
            "archive" -> authorizedJson("/v1/chats/${chat.id}/archive", "PATCH", JSONObject().put("archived", !chat.archived))
            "mute", "pin" -> authorizedJson("/v1/chats/${chat.id}/preferences", "PATCH",
                JSONObject().put(if (action == "mute") "muted" else "pinned", if (action == "mute") !chat.muted else !chat.pinned))
            "delete" -> authorizedJson(if (chat.type == "group") "/v1/chats/${chat.id}/members/me" else "/v1/chats/${chat.id}", "DELETE")
            "block" -> {
                require(chat.type == "direct")
                val other = chat.members.first { it.id != currentUserId }
                UUID.fromString(other.id)
                authorizedJson("/v1/blocks/${other.id}", "POST", JSONObject())
            }
            else -> error("Неизвестное действие")
        }
        if (action in listOf("delete", "block")) synchronized(this) { messagesCache.remove(chat.id) }
    }

    internal suspend fun serviceMessages(search: String = ""): List<ServiceEntry> {
        val query = java.net.URLEncoder.encode(search.take(200), "UTF-8")
        val entries = (authorizedJson("/v1/service-chat/messages?search=$query").optJSONArray("messages") ?: JSONArray()).objects().map {
            ServiceEntry(it.optString("id"), it.optString("body"), it.optString("author"), it.optString("created_at"))
        }
        if (search.isBlank()) cachedServiceMessages = entries
        return entries
    }

    internal suspend fun sendServiceMessage(body: String, requestId: String) {
        require(body.isNotBlank() && body.length <= 4000)
        UUID.fromString(requestId)
        authorizedJson("/v1/service-chat/messages", "POST", JSONObject().put("body", body.trim())
            .put("requestId", requestId).put("version", "Android ${BuildConfig.VERSION_NAME}"))
    }

    suspend fun profile(userId: String): SignedInUser {
        UUID.fromString(userId)
        val profile = parseUser(authorizedJson("/v1/users/$userId/profile").getJSONObject("profile"))
        synchronized(this) { profileCache[userId] = profile; if (profileCache.size > 32) profileCache.remove(profileCache.keys.first()) }
        return profile
    }

    @Synchronized fun cachedProfile(userId: String) = profileCache[userId]
    internal suspend fun settingsRequest(path: String, method: String = "GET", body: JSONObject? = null): JSONObject {
        require(NativeSettingsPolicy.allows(path, method)) { "Неподдерживаемый запрос настроек" }
        return authorizedJson(path, method, body)
    }
    internal suspend fun saveSettingsProfile(name: String, username: String?, bio: String): JSONObject =
        authorizedJson("/v1/me", "PATCH", JSONObject().put("displayName", name).put("bio", bio).apply { username?.let { put("username", it) } })

    internal suspend fun settingsImage(kind: String, dataUrl: String): JSONObject {
        require(kind == "avatar" || kind == "cover")
        if (dataUrl.isEmpty()) return authorizedJson("/v1/me/$kind", "DELETE")
        require(dataUrl.length <= 6_000_000)
        val match = Regex("^data:(image/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$").matchEntire(dataUrl)
            ?: throw IllegalArgumentException("Выберите фотографию PNG, JPEG или WebP")
        val bytes = android.util.Base64.decode(match.groupValues[2], android.util.Base64.DEFAULT)
        val body = MultipartBody.Builder().setType(MultipartBody.FORM).addFormDataPart(kind, "$kind.${match.groupValues[1].substringAfter('/')}", bytes.toRequestBody(match.groupValues[1].toMediaType())).build()
        return authorizedUpload("/v1/me/$kind", body)
    }
    internal fun settingsUser(json: JSONObject): SignedInUser = parseUser(json)
    suspend fun appearance(): JSONObject = authorizedJson("/v1/me/appearance").getJSONObject("appearance")
    suspend fun saveAppearance(theme: String, syncEnabled: Boolean) {
        require(theme in listOf("default", "light", "black"))
        authorizedJson("/v1/me/appearance", "PUT", JSONObject().put("theme", theme).put("syncEnabled", syncEnabled))
    }

    suspend fun updateProfile(name: String, bio: String): SignedInUser = parseUser(
        authorizedJson("/v1/me", "PATCH", JSONObject().put("displayName", name.trim()).put("bio", bio)).getJSONObject("user"),
    )

    suspend fun directChat(friend: FriendSummary): ChatSummary = createChat("direct", null, listOf(friend))

    suspend fun createGroup(title: String, friends: List<FriendSummary>, self: SignedInUser): ChatSummary {
        require(title.trim().length in 1..80 && friends.size in 1..49)
        val chat = createChat("group", title.trim(), friends)
        return chat.copy(members = listOf(ChatMember(self.id, self.displayName, self.avatarUrl, self.username)) + chat.members)
    }

    private suspend fun createChat(type: String, title: String?, friends: List<FriendSummary>): ChatSummary {
        val members = friends.distinctBy { it.id }.map { friend ->
            UUID.fromString(friend.id)
            ChatMember(friend.id, friend.displayName, friend.avatarUrl, friend.username)
        }
        val body = JSONObject().put("type", type).putOpt("title", title).put("memberIds", JSONArray(members.map { it.id }))
        // The create endpoint returns only the ID, including for existing direct chats.
        val id = authorizedJson("/v1/chats", "POST", body).getJSONObject("chat").getString("id")
        return ChatSummary(id, type, title, members, null, null, if (type == "direct") members.single().avatarUrl else null)
    }

    suspend fun forgotPassword(email: String) {
        publicJson("/v1/auth/forgot-password", JSONObject().put("email", email.trim().lowercase()).put("codeFormat", "numeric"))
    }

    internal suspend fun approveComputerLogin(challenge: String) {
        require(Regex("[A-Za-z0-9_-]{43}").matches(challenge))
        authorizedJson("/v1/auth/qr/approve", "POST", JSONObject().put("challenge", challenge))
    }

    suspend fun resetPassword(email: String, token: String, password: String) {
        publicJson("/v1/auth/reset-password", JSONObject().put("email", email.trim().lowercase()).put("token", token.trim()).put("password", password))
    }

    suspend fun inviteFriend(friendId: String, link: String) {
        val chat = authorizedJson("/v1/chats", "POST", JSONObject().put("type", "direct").put("memberIds", JSONArray().put(friendId))).getJSONObject("chat")
        sendMessage(chat.getString("id"), link)
    }

    suspend fun sendFriendRequest(username: String) {
        authorizedJson("/v1/friends/requests", "POST", JSONObject().put("username", username.trim().removePrefix("@").lowercase()))
    }

    suspend fun respondFriendRequest(requestId: String, action: String) {
        require(action == "accept" || action == "decline")
        authorizedJson("/v1/friends/requests/$requestId/$action", "POST", JSONObject())
    }

    suspend fun activeCall(chatId: String): ActiveCall? =
        authorizedJson("/v1/chats/$chatId/active-call").optJSONObject("call")?.let(::parseActiveCall)

    suspend fun callContext(roomId: String): ActiveCall? =
        authorizedJson("/v1/calls/$roomId/context").optJSONObject("call")?.let(::parseActiveCall)

    suspend fun startChatCall(chatId: String, roomId: String) {
        authorizedJson("/v1/chats/$chatId/calls", "POST", JSONObject().put("roomId", roomId))
    }

    suspend fun inviteToCall(roomId: String, userIds: List<String>) {
        authorizedJson("/v1/calls/$roomId/invitations", "POST", JSONObject().put("userIds", JSONArray(userIds)))
    }

    suspend fun respondToCall(invitationId: String, action: String): String {
        require(action == "accept" || action == "decline")
        return authorizedJson(
            "/v1/call-invitations/$invitationId/respond",
            "POST",
            JSONObject().put("action", action),
        ).getJSONObject("invitation").getString("roomId")
    }

    suspend fun downloadChatImage(messageId: String, full: Boolean): ByteArray {
        UUID.fromString(messageId)
        val path = "/v1/messages/$messageId/image?variant=" + if (full) "full" else "thumbnail"
        return authorizedImage(path, 20L * 1024 * 1024)
    }

    internal suspend fun gifAsset(id: String, thumbnail: Boolean): ByteArray {
        UUID.fromString(id)
        val path = "/v1/gifs/assets/$id" + if (thumbnail) "?variant=thumbnail" else ""
        return authorizedImage(path, if (thumbnail) 64L * 1024 else 30L * 1024 * 1024)
    }

    private suspend fun authorizedImage(path: String, limit: Long): ByteArray = withContext(Dispatchers.IO) {
        val token = accessToken ?: throw ApiException("UNAUTHORIZED", "Требуется вход", 401)
        fun fetch(bearer: String): ByteArray = servers.execute(path) {
            it.header("Authorization", "Bearer $bearer").build()
        }.use { response ->
            if (!response.isSuccessful) throw ApiException("IMAGE_FAILED", "Не удалось загрузить фото (${response.code})", response.code)
            val body = response.body ?: error("Пустое изображение")
            require(body.contentType()?.type == "image") { "Сервер вернул не изображение" }
            require(body.contentLength() <= limit) { "Изображение слишком большое" }
            val output = java.io.ByteArrayOutputStream()
            body.byteStream().use { input -> copyBounded(input, output, limit) }
            output.toByteArray()
        }
        try { fetch(token) } catch (error: ApiException) {
            if (error.status != 401) throw error
            refreshMutex.withLock {
                if (accessToken == token) refresh(sessions.readRefreshToken() ?: throw error)
            }
            fetch(accessToken ?: throw error)
        }
    }

    private suspend fun publicJson(path: String, body: JSONObject): JSONObject = withContext(Dispatchers.IO) {
        execute(path) { it.post(body.toString().toRequestBody(jsonType)).build() }
    }

    private suspend fun authorizedJson(path: String, method: String = "GET", body: JSONObject? = null, retry: Boolean = true): JSONObject =
        withContext(Dispatchers.IO) {
            val token = accessToken ?: throw ApiException("UNAUTHORIZED", "Требуется вход", 401)
            try {
                execute(path) { builder ->
                    builder.header("Authorization", "Bearer $token")
                    if (method == "GET") builder.get() else builder.method(method, (body ?: JSONObject()).toString().toRequestBody(jsonType))
                    builder.build()
                }
            } catch (error: ApiException) {
                if (error.status != 401 || !retry) throw error
                val refreshToken = sessions.readRefreshToken() ?: throw error
                refreshMutex.withLock { if (accessToken == token) refresh(refreshToken) }
                authorizedJson(path, method, body, false)
            }
        }

    private suspend fun refresh(refreshToken: String) {
        val generation = synchronized(sessionLock) { sessionGeneration }
        val session = publicJson("/v1/auth/refresh", JSONObject().put("refreshToken", refreshToken)).getJSONObject("session")
        synchronized(sessionLock) {
            // Logout or another login owns the newer session. A late HTTP reply must not restore it.
            if (sessionGeneration != generation) throw ApiException("UNAUTHORIZED", "Требуется вход", 401)
            accessToken = session.getString("accessToken")
            sessions.saveRefreshToken(session.getString("refreshToken"))
        }
    }

    private fun acceptSession(json: JSONObject): SignedInSession {
        val session = json.getJSONObject("session")
        val user = parseUser(json.getJSONObject("user"))
        val token = session.getString("accessToken")
        val refreshToken = session.getString("refreshToken")
        synchronized(sessionLock) {
            sessionGeneration++
            currentUserId = user.id
            accessToken = token
            sessions.saveRefreshToken(refreshToken)
        }
        return SignedInSession(user, token, refreshToken)
    }

    private fun clearSession() {
        synchronized(sessionLock) {
            sessionGeneration++
            accessToken = null; currentUserId = null; sessions.clear()
        }
        synchronized(linkPreviews) { linkPreviews.clear() }
        synchronized(this) { messagesCache.clear(); profileCache.clear(); cachedServiceMessages = null }
    }

    private fun execute(path: String, build: (Request.Builder) -> Request): JSONObject = servers.execute(path, build).use { response ->
        val json = runCatching { JSONObject(response.body?.string().orEmpty()) }.getOrElse { JSONObject() }
        if (!response.isSuccessful) throw ApiException(
            json.optString("code", "REQUEST_FAILED"),
            json.optString("message", "Ошибка сервера (${response.code})"),
            response.code,
            recoveryRetryAfter(response.header("Retry-After"), json.opt("retryAfterSeconds").takeUnless { it == JSONObject.NULL } ?: json.opt("retryAfter")),
        )
        json
    }

    private fun parseUser(json: JSONObject) = SignedInUser(
        json.optString("id"), json.optString("username"),
        json.optString("displayName", json.optString("display_name", "Пользователь")),
        json.optString("email"), json.nullableString("avatarUrl"),
        json.optString("bio"), json.nullableString("coverUrl"),
        json.optBoolean("emailVerified"), json.optString("registeredAt"), json.optBoolean("canAccessStore"),
    )

    private fun parseChat(json: JSONObject): ChatSummary {
        val members = (json.optJSONArray("members") ?: JSONArray()).objects().map {
            ChatMember(it.optString("id"), it.optString("displayName", it.optString("display_name")), it.nullableString("avatarUrl"), it.optString("username"), normalizePresence(it.optString("presence")))
        }
        return ChatSummary(
            json.optString("id"), json.optString("type"), json.nullableString("title"), members,
            json.nullableString("lastMessage"), json.nullableString("lastMessageAt"), json.nullableString("avatarUrl"),
            json.optBoolean("archived"), json.optBoolean("muted"), json.optBoolean("pinned"), json.optBoolean("isSaved"), json.optInt("unreadCount"),
        )
    }

    private fun parseFriend(json: JSONObject) = FriendSummary(
        json.optString("id"), json.optString("username"),
        json.optString("displayName", json.optString("display_name")), json.nullableString("avatarUrl"),
        json.optString("presence", "offline"),
    )

    private fun parseFriendRequest(json: JSONObject) = FriendRequestSummary(
        id = json.optString("id"),
        senderId = json.optString("sender_id", json.optString("senderId")),
        recipientId = json.optString("recipient_id", json.optString("recipientId")),
        profileId = json.optString("profile_id", json.optString("profileId")),
        username = json.optString("username"),
        displayName = json.optString("display_name", json.optString("displayName", "Пользователь")),
        avatarUrl = json.nullableString("avatarUrl"),
        presence = json.optString("presence", "offline"),
    )

    private fun parseActiveCall(json: JSONObject) = ActiveCall(
        roomId = json.optString("roomId"),
        chatId = json.nullableString("chatId"),
        title = json.optString("title", "Звонок Trlka"),
        memberIds = (json.optJSONArray("memberIds") ?: JSONArray()).let { array ->
            (0 until array.length()).mapNotNull { array.optString(it).takeIf(String::isNotBlank) }
        },
        participants = (json.optJSONArray("participants") ?: JSONArray()).objects().map {
            CallParticipant(it.nullableString("userId"), it.optString("displayName", "Участник"), it.nullableString("avatarUrl"))
        },
    )

    private fun parseCall(json: JSONObject) = CallSummary(
        json.optString("id"), json.optString("room_id", json.optString("roomId")),
        json.optString("started_at", json.optString("startedAt")),
        json.optInt("duration_seconds", json.optInt("durationSeconds")),
        (json.optJSONArray("participants") ?: JSONArray()).objects().map {
            CallParticipant(
                userId = it.nullableString("userId"),
                displayName = it.optString("displayName", "Участник"),
                avatarUrl = it.nullableString("avatarUrl"),
            )
        },
    )

    internal fun parseMessage(json: JSONObject) = ChatMessage(
        json.optString("id"), json.optString("body"), json.nullableString("sender_id"),
        json.optString("display_name", json.optString("displayName", "Trlka")),
        json.optString("created_at", json.optString("createdAt")),
        json.optString("kind", "text"), json.nullableString("avatar_url"), json.nullableString("expires_at"),
        json.optJSONObject("metadata")?.optInt("width") ?: 0,
        json.optJSONObject("metadata")?.optInt("height") ?: 0,
        json.optJSONObject("metadata")?.optString("filename").orEmpty(),
        json.optJSONObject("metadata")?.optString("mime", "application/octet-stream") ?: "application/octet-stream",
        json.optJSONObject("metadata")?.optLong("size") ?: 0,
        parseReactions(json.optJSONArray("reactions")),
        (json.optJSONObject("reply_to") ?: json.optJSONObject("metadata")?.optJSONObject("replyTo"))?.optString("body"),
        !json.isNull("deleted_at") || json.optJSONObject("metadata")?.optBoolean("deleted") == true,
        json.optJSONObject("metadata")?.optJSONObject("gif")?.let(::parseChatGif),
        json.optJSONObject("metadata")?.nullableString("roomId"),
        json.optJSONObject("metadata")?.optBoolean("ended") == true,
    )
    internal fun parseReactions(array: JSONArray?) = (array ?: JSONArray()).objects().map {
        val ids = it.optJSONArray("userIds") ?: JSONArray()
        ChatReaction(it.optString("emoji"), it.optInt("count", ids.length()), it.optBoolean("reactedByMe") || (0 until ids.length()).any { index -> ids.optString(index) == currentUserId })
    }
}

data class ChatReader(val name: String, val avatar: String?, val at: String)

private fun JSONArray.objects(): List<JSONObject> = (0 until length()).mapNotNull { optJSONObject(it) }
private fun JSONObject.nullableString(key: String): String? = if (!has(key) || isNull(key)) null else optString(key).takeIf { it.isNotBlank() }

sealed interface RoomEvent {
    data object Connected : RoomEvent
    data class Created(val roomId: String) : RoomEvent
    data class Error(val message: String) : RoomEvent
    data object Disconnected : RoomEvent
}

class RoomSignaling internal constructor(
    private val webSockets: WebSocket.Factory,
    private val servers: ServerEndpoints,
    private val identityStore: RoomCallIdentityStore = MemoryRoomCallIdentityStore(),
    private val onEvent: (RoomEvent) -> Unit,
) {
    constructor(onEvent: (RoomEvent) -> Unit) : this(
        OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS).build(), androidServers, onEvent = onEvent,
    )
    constructor(context: android.content.Context, onEvent: (RoomEvent) -> Unit) : this(
        OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS).build(), androidServers,
        AndroidRoomCallIdentityStore(context), onEvent,
    )
    private var identity: RoomCallIdentity? = null
    var fileOrigin: String? = null; private set
    private var connectedRoomId: String? = null
    val room = NativeRoomState()
    var onSignal: ((JSONObject) -> Unit)? = null
    val pendingSignals = mutableListOf<JSONObject>()
    var latestIceConfig: JSONObject? = null; private set
    fun send(message: JSONObject): Boolean = socket?.send(message.toString()) == true
    fun activity(action: JSONObject): Boolean {
        val snapshot = room.activity?.let { JSONObject(it) } ?: return false
        return send(JSONObject().put("type", "activity-action").put("revision", snapshot.optLong("revision")).put("action", action))
    }
    // Signaling expects JSON ping messages, not WebSocket control-frame pings.
    @Volatile private var socket: WebSocket? = null
    private val main = android.os.Handler(android.os.Looper.getMainLooper())
    private val heartbeatExecutor = java.util.concurrent.Executors.newSingleThreadScheduledExecutor { runnable ->
        Thread(runnable, "room-heartbeat").apply { isDaemon = true }
    }
    private var heartbeatTask: java.util.concurrent.ScheduledFuture<*>? = null
    private var heartbeat: RoomHeartbeat? = null
    private fun beginHeartbeat(webSocket: WebSocket) {
        heartbeatTask?.cancel(false)
        heartbeat?.stop()
        val watch = RoomHeartbeat().also { it.start(android.os.SystemClock.elapsedRealtime()) }
        heartbeat = watch
        heartbeatTask = heartbeatExecutor.scheduleAtFixedRate({
            if (socket !== webSocket) return@scheduleAtFixedRate
            when (watch.tick(android.os.SystemClock.elapsedRealtime())) {
                RoomHeartbeat.Tick.PING -> {
                    val queued = webSocket.send(JSONObject().put("type", "ping").put("timestamp", System.currentTimeMillis()).toString())
                    if (!queued) main.post { connectionLost(webSocket) }
                }
                RoomHeartbeat.Tick.EXPIRED -> main.post { connectionLost(webSocket) }
                RoomHeartbeat.Tick.WAIT -> Unit
            }
        }, 0, 1, TimeUnit.SECONDS)
    }
    private fun connectionLost(webSocket: WebSocket) {
        if (socket !== webSocket) return
        socket = null
        connectedRoomId = null
        heartbeatTask?.cancel(false); heartbeatTask = null
        heartbeat?.stop(); heartbeat = null
        pendingSignals.clear()
        webSocket.cancel()
        onEvent(RoomEvent.Disconnected)
    }

    fun create(roomId: String, user: SignedInUser, accessToken: String) = connect("create-room", roomId, user, accessToken)
    fun join(roomId: String, user: SignedInUser, accessToken: String) = connect("join-room", roomId, user, accessToken)

    private fun connect(action: String, roomId: String, user: SignedInUser, accessToken: String) {
        if (!Regex("^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{12}$").matches(roomId)) {
            onEvent(RoomEvent.Error("Проверьте код или ссылку комнаты"))
            return
        }
        val current = identity?.takeIf { it.userId == user.id } ?: identityStore.read(user.id)
        if (socket != null) {
            if (identity?.roomId == roomId && identity?.userId == user.id) {
                if (connectedRoomId == roomId && room.selfId.isNotEmpty()) onEvent(RoomEvent.Created(roomId))
                // One handshake at a time, including the interval before joined-room.
            } else onEvent(RoomEvent.Error("Сначала завершите текущий звонок."))
            return
        }
        val call = current?.let { if (it.roomId == roomId) it else it.copy(roomId = roomId, joined = false) }
            ?: RoomCallIdentity(roomId, user.id)
        if (call !== current) latestIceConfig = null
        identity = call
        if (runCatching { identityStore.save(call) }.isFailure) {
            onEvent(RoomEvent.Error("Не удалось подключить медиа"))
            return
        }
        room.reset()
        onSignal = null
        pendingSignals.clear()
        val socketUrl = servers.socketUrl("/ws?room=$roomId&cid=${UUID.randomUUID()}")
        fileOrigin = socketUrl.substringBefore("/ws").replaceFirst("wss://", "https://")
        val request = Request.Builder().url(socketUrl).build()
        socket = webSockets.newWebSocket(request, object : WebSocketListener() {
            private var lastJoinAction = ""
            private var recoveredMissingCreate = false
            private fun handshake(webSocket: WebSocket, kind: String) {
                if (socket !== webSocket) return
                // Persist before sending, so a crash before ACK can reclaim the same participant.
                call.joined = true
                if (runCatching { identityStore.save(call) }.isFailure) {
                    close(); onEvent(RoomEvent.Error("Не удалось подключить медиа")); return
                }
                lastJoinAction = kind
                val queued = webSocket.send(
                    JSONObject().put("type", kind).put("roomId", roomId)
                        .put("clientId", call.clientId).put("sessionId", call.sessionId)
                        .put("authToken", accessToken).put("name", user.displayName).put("avatar", user.avatarUrl)
                        .put("activityVersion", 2).put("pokerSeats", 8).put("tabletVersion", 3).put("pokerFlow", 2).put("propertyRules", 2).put("propertyRoll", 2).toString(),
                )
                if (!queued) connectionLost(webSocket)
            }
            override fun onOpen(webSocket: WebSocket, response: Response) {
                main.post {
                    if (socket !== webSocket) return@post
                    onEvent(RoomEvent.Connected)
                    beginHeartbeat(webSocket)
                    // A cancelled connection may open late. Never let it join the room.
                    handshake(webSocket, if (call.joined) "join-room" else action)
                }
            }
            override fun onMessage(webSocket: WebSocket, text: String) {
                val message = runCatching { JSONObject(text) }.getOrNull() ?: return
                main.post {
                    if (socket !== webSocket) return@post
                    if (message.optString("type") == "pong") {
                        heartbeat?.acknowledge(android.os.SystemClock.elapsedRealtime())
                        return@post
                    }
                    if (message.optString("type") == "error" && message.optString("code") == "ROOM_NOT_FOUND" &&
                        connectedRoomId == null && action == "create-room" && lastJoinAction == "join-room" && !recoveredMissingCreate) {
                        // The first create frame may have been lost before the room existed.
                        recoveredMissingCreate = true
                        handshake(webSocket, "create-room")
                        return@post
                    }
                    if (message.optString("type") == "ice-config") latestIceConfig = message
                    room.accept(message)
                    if (onSignal != null) onSignal?.invoke(message)
                    else if (message.optString("type") in listOf("ice-config", "offer", "answer", "ice-candidate")) {
                        if (pendingSignals.size < 256) pendingSignals.add(message)
                    }
                    when (message.optString("type")) {
                        "joined-room" -> { connectedRoomId = roomId; onEvent(RoomEvent.Created(roomId)) }
                        "error" -> {
                            // A rejected handshake must not keep a heartbeat and a socket alive.
                            if (connectedRoomId == null) { close(); pendingSignals.clear() }
                            onEvent(RoomEvent.Error(message.optString("message", "Ошибка комнаты")))
                        }
                    }
                }
            }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) { main.post { connectionLost(webSocket) } }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) { main.post { connectionLost(webSocket) } }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { main.post { connectionLost(webSocket) } }
        })
    }

    fun close() {
        fileOrigin = null
        connectedRoomId = null
        identity = null
        onSignal = null
        pendingSignals.clear()
        latestIceConfig = null
        val previous = socket; socket = null
        heartbeatTask?.cancel(false); heartbeatTask = null
        heartbeat?.stop(); heartbeat = null
        previous?.close(1000, "Выход")
    }
    fun dispose() { close(); heartbeatExecutor.shutdownNow() }
}
