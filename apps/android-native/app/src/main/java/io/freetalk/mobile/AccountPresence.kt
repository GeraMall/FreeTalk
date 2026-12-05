package io.freetalk.mobile

internal fun normalizePresence(value: String) = value.takeIf { it in setOf("online", "away", "dnd", "offline") } ?: "offline"

internal fun presenceLabel(status: String) = when (normalizePresence(status)) {
    "online" -> "В сети"
    "away" -> "Нет на месте"
    "dnd" -> "Не беспокоить"
    else -> "Не в сети"
}

/** Realtime updates received during an HTTP load must survive that older snapshot. */
internal class AccountPresence {
    private val updates = linkedMapOf<String, String>()
    fun reconnected() { updates.clear() }
    fun update(userId: String, status: String) {
        if (userId.isBlank()) return
        updates[userId] = normalizePresence(status)
        if (updates.size > 4096) updates.remove(updates.keys.first())
    }
    fun chat(chat: ChatSummary) = chat.copy(members = chat.members.map { member ->
        updates[member.id]?.let { member.copy(presence = it) } ?: member
    })
    fun snapshot(data: AccountData) = data.copy(
        chats = data.chats.map(::chat),
        friends = data.friends.map { friend -> updates[friend.id]?.let { friend.copy(presence = it) } ?: friend },
    )
}
