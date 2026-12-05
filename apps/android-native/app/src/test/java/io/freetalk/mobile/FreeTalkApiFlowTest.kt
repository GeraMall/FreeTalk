package io.freetalk.mobile

import java.io.ByteArrayOutputStream
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.async
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

/** Real HTTP client flows against an isolated server, without Android credentials or live accounts. */
class FreeTalkApiFlowTest {
    private class Tokens : RefreshTokenStore {
        var value: String? = null
        override fun readRefreshToken() = value
        override fun saveRefreshToken(token: String) { value = token }
        override fun clear() { value = null }
    }
    private val messageId = "f9d1e1b2-c36e-4d51-bd92-3e3c9c4dbeab"
    private val chatId = "aa121533-214d-4123-8a12-234865128cad"
    private fun json(body: String) = MockResponse().setHeader("Content-Type", "application/json").setBody(body)
    private fun session(token: String) = """{"session":{"accessToken":"$token","refreshToken":"refresh-$token"},"user":{"id":"user","displayName":"Alex"}}"""

    private fun withApi(dispatch: (RecordedRequest) -> MockResponse, test: suspend (FreeTalkApi, Tokens, MockWebServer) -> Unit) = runBlocking {
        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                "/api/health" -> json("""{"ok":true,"service":"freetalk-api"}""")
                "/api/v1/auth/login" -> json(session("old"))
                else -> dispatch(request)
            }
        }
        server.start()
        try {
            val tokens = Tokens()
            val api = FreeTalkApi(tokens, ServerEndpoints(listOf(server.url("/api").toString()),
                OkHttpClient.Builder().followRedirects(false).retryOnConnectionFailure(false).build()))
            api.login("alex", "test-only-password")
            test(api, tokens, server)
        } finally { server.shutdown() }
    }

    @Test fun attachmentRefreshesExpiredSessionAndWritesOnlySuccessfulBody() {
        var downloads = 0
        var refreshes = 0
        withApi({ request -> when (request.path) {
            "/api/v1/auth/refresh" -> { refreshes++; assertEquals("refresh-old", JSONObject(request.body.readUtf8()).getString("refreshToken")); json(session("fresh")) }
            "/api/v1/messages/$messageId/file" -> {
                downloads++
                if (request.getHeader("Authorization") == "Bearer old") MockResponse().setResponseCode(401).setBody("not file bytes")
                else { assertEquals("Bearer fresh", request.getHeader("Authorization")); MockResponse().setBody("correct file") }
            }
            else -> error("Unexpected request ${request.path}")
        } }) { api, tokens, _ ->
            val output = ByteArrayOutputStream()
            api.saveAttachment(messageId, output)
            assertEquals("correct file", output.toString())
            assertEquals("refresh-fresh", tokens.value)
        }
        assertEquals(2, downloads); assertEquals(1, refreshes)
    }

    @Test fun forbiddenAttachmentDoesNotRefreshOrWriteAnErrorPage() {
        var downloads = 0
        withApi({ request ->
            assertEquals("/api/v1/messages/$messageId/file", request.path)
            downloads++; MockResponse().setResponseCode(403).setBody("forbidden")
        }) { api, _, _ ->
            val output = ByteArrayOutputStream()
            val failure = runCatching { api.saveAttachment(messageId, output) }.exceptionOrNull()
            assertEquals(403, (failure as ApiException).status)
            assertEquals(0, output.size())
        }
        assertEquals(1, downloads)
    }

    @Test fun aSecondUnauthorizedAttachmentFailsWithoutLooping() {
        var downloads = 0
        var refreshes = 0
        withApi({ request -> if (request.path == "/api/v1/auth/refresh") {
            refreshes++; json(session("fresh"))
        } else { downloads++; MockResponse().setResponseCode(401) } }) { api, _, _ ->
            assertTrue(runCatching { api.saveAttachment(messageId, ByteArrayOutputStream()) }.exceptionOrNull() is ApiException)
        }
        assertEquals(2, downloads); assertEquals(1, refreshes)
    }

    @Test fun aDestinationWriteFailureIsNeverReplayed() {
        var downloads = 0
        withApi({ downloads++; MockResponse().setBody("file bytes") }) { api, _, _ ->
            val output = object : java.io.OutputStream() {
                override fun write(value: Int) { throw java.io.IOException("Storage full") }
            }
            assertTrue(runCatching { api.saveAttachment(messageId, output) }.exceptionOrNull() is java.io.IOException)
        }
        assertEquals(1, downloads)
    }

    @Test fun chatReplyEditReactionsAndDeletePreserveTheirApiContract() {
        val operations = mutableListOf<String>()
        withApi({ request ->
            assertEquals("Bearer old", request.getHeader("Authorization"))
            operations += request.method!!
            val body = request.body.readUtf8().let { if (it.isBlank()) JSONObject() else JSONObject(it) }
            when (request.method) {
                "POST" -> {
                    assertEquals("/api/v1/chats/$chatId/messages", request.path)
                    assertEquals("reply", body.getString("body")); assertEquals(messageId, body.getString("replyToMessageId"))
                    json("""{"message":{"id":"$messageId","body":"reply","sender_id":"user","display_name":"Alex","created_at":"2026-11-29T12:00:00Z"}}""")
                }
                "PATCH" -> { assertEquals("edited", body.getString("body")); json("{}") }
                "PUT" -> {
                    assertEquals("/api/v1/messages/$messageId/reactions", request.path)
                    assertEquals("❤️", body.getString("emoji")); assertFalse(body.getBoolean("remove"))
                    json("""{"reactions":[{"emoji":"❤️","count":1,"reactedByMe":true}]}""")
                }
                "DELETE" -> { assertEquals("/api/v1/messages/$messageId", request.path); json("{}") }
                else -> error("Unexpected request")
            }
        }) { api, _, _ ->
            assertEquals(messageId, api.sendMessage(chatId, " reply ", messageId).id)
            assertEquals("reply", api.cachedMessages(chatId)!!.single().body)
            api.editMessage(messageId, "edited")
            assertEquals(ChatReaction("❤️", 1, true), api.react(messageId, "❤️", false).single())
            api.deleteMessage(messageId)
        }
        assertEquals(listOf("POST", "PATCH", "PUT", "DELETE"), operations)
    }

    @Test fun logoutCannotBeUndoneByAnAlreadyRunningRefresh() {
        val started = java.util.concurrent.CountDownLatch(1)
        val release = java.util.concurrent.CountDownLatch(1)
        withApi({ request -> when (request.path) {
            "/api/v1/auth/refresh" -> {
                started.countDown()
                check(release.await(10, java.util.concurrent.TimeUnit.SECONDS))
                json(session("fresh"))
            }
            "/api/v1/auth/logout" -> json("{}")
            else -> MockResponse().setResponseCode(401)
        } }) { api, tokens, _ ->
            kotlinx.coroutines.coroutineScope {
                val download = async(kotlinx.coroutines.Dispatchers.IO) { runCatching { api.saveAttachment(messageId, ByteArrayOutputStream()) } }
                try {
                    assertTrue(started.await(5, java.util.concurrent.TimeUnit.SECONDS))
                    api.logout()
                } finally { release.countDown() }
                download.await()
                assertNull(api.accessToken)
                assertNull(tokens.value)
            }
        }
    }

    @Test fun passwordRecoveryUsesNumericCodeAndPreservesExpiredCodeError() {
        var requests = 0
        withApi({ request ->
            requests++
            assertNull(request.getHeader("Authorization"))
            val body = JSONObject(request.body.readUtf8())
            assertEquals("alex@example.com", body.getString("email"))
            if (request.path == "/api/v1/auth/forgot-password") {
                assertEquals("numeric", body.getString("codeFormat")); json("{}")
            } else {
                assertEquals("/api/v1/auth/reset-password", request.path)
                assertEquals("123456", body.getString("token"))
                json("""{"code":"INVALID_TOKEN","message":"Expired code"}""").setResponseCode(400)
            }
        }) { api, _, _ ->
            api.forgotPassword(" Alex@example.com ")
            val error = runCatching { api.resetPassword(" Alex@example.com ", " 123456 ", "Password1234") }.exceptionOrNull()
            assertEquals("INVALID_TOKEN", (error as ApiException).code)
        }
        assertEquals(2, requests)
    }

    @Test fun recoveryRateErrorsKeepTheActualRetryAfterWithoutReplayingThePost() {
        for ((header, body, expected) in listOf(
            Triple("123", "{}", 123),
            Triple(null, "\"retryAfterSeconds\":75", 75),
            Triple(null, "\"retryAfterSeconds\":null,\"retryAfter\":90", 90),
        )) {
            var requests = 0
            withApi({ request ->
                requests++
                assertEquals("/api/v1/auth/forgot-password", request.path)
                val response = json("""{"code":"RATE_LIMITED","message":"Too many requests"${if (body == "{}") "" else ",$body"}}""").setResponseCode(429)
                if (header != null) response.setHeader("Retry-After", header)
                response
            }) { api, _, _ ->
                val error = runCatching { api.forgotPassword("test@example.test") }.exceptionOrNull() as ApiException
                assertEquals(429, error.status)
                assertEquals(expected, error.retryAfterSeconds)
            }
            assertEquals(1, requests)
        }
    }

    @Test fun synchronousRecoveryAdmissionIssuesOneHttpPostForTwoImmediateCallbacks() {
        val started = java.util.concurrent.CountDownLatch(1)
        val release = java.util.concurrent.CountDownLatch(1)
        var requests = 0
        withApi({ request ->
            requests++
            val payload = JSONObject(request.body.readUtf8())
            assertEquals("numeric", payload.getString("codeFormat"))
            started.countDown()
            check(release.await(10, java.util.concurrent.TimeUnit.SECONDS))
            json("{}")
        }) { api, _, _ ->
            kotlinx.coroutines.coroutineScope {
                val gate = RecoveryRequestGate()
                fun send() = if (!gate.tryStart(RecoveryAction.SEND)) null else async(kotlinx.coroutines.Dispatchers.Default) {
                    try { api.forgotPassword("test@example.test") }
                    finally { gate.finish(RecoveryAction.SEND) }
                }
                val first = send()
                assertNotNull(first)
                assertNull(send())
                assertFalse(gate.tryStart(RecoveryAction.RESET))
                try { assertTrue(started.await(5, java.util.concurrent.TimeUnit.SECONDS)) }
                finally { release.countDown() }
                first!!.await()
            }
        }
        assertEquals(1, requests)
    }

    @Test fun passwordResetKeepsTheLeadingZeroAndDoesNotMislabelInvalidCodeAsRateLimited() {
        withApi({ request ->
            assertEquals("/api/v1/auth/reset-password", request.path)
            val payload = JSONObject(request.body.readUtf8())
            assertEquals("001234", payload.getString("token"))
            assertEquals("test@example.test", payload.getString("email"))
            json("""{"code":"INVALID_TOKEN","message":"Invalid code"}""").setResponseCode(400)
        }) { api, _, _ ->
            val error = runCatching { api.resetPassword(" Test@example.test ", " 001234 ", "Password1234") }.exceptionOrNull() as ApiException
            assertEquals(400, error.status)
            assertEquals("INVALID_TOKEN", error.code)
            assertNull(error.retryAfterSeconds)
        }
    }

    @Test fun initialChatSnapshotPreservesServerPresenceWithoutInferringInvisibleUsers() {
        withApi({ request -> when (request.path) {
            "/api/v1/chats" -> json("""{"chats":[{"id":"chat","type":"direct","members":[{"id":"one","presence":"online"},{"id":"two","presence":"dnd"},{"id":"three","presence":"offline"},{"id":"hidden","presence":"invisible"}]}]}""")
            else -> json("{}")
        } }) { api, _, _ ->
            assertEquals(listOf("online", "dnd", "offline", "offline"), api.loadAccountData().chats.single().members.map { it.presence })
        }
    }
}
