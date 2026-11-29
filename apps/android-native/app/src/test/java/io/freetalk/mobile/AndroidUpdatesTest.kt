package io.freetalk.mobile

import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class AndroidUpdatesTest {
    private fun manifest(code: Int = 237, minSdk: Int = 29) = JSONObject()
        .put("schemaVersion", 1).put("packageName", "io.freetalk.mobile")
        .put("versionCode", code).put("versionName", "0.4.0-beta.$code").put("minSdk", minSdk)
        .put("downloadUrl", "https://trlka.com/downloads/android/Trlka_0.4.0-beta.${code}_android.apk")
        .put("sha256", "a".repeat(64)).put("notes", "Test release")

    @Test fun updatesAreExplicitlyCheckedAndOnlyANewerVerifiedManifestCanBeOpened() = runBlocking {
        val server = MockWebServer(); server.start()
        try {
            val updates = AndroidUpdates(236, "0.4.0-beta.236", 36, manifestUrl = server.url("/latest.json"))
            assertTrue(runCatching { updates.downloadUrl() }.isFailure)
            server.enqueue(MockResponse().setBody(manifest().toString()))
            val result = updates.check()
            assertEquals("available", result.getString("kind"))
            assertEquals("0.4.0-beta.237", result.getString("version"))
            assertEquals(manifest().getString("downloadUrl"), updates.downloadUrl())
            val request = server.takeRequest()
            assertEquals("GET", request.method); assertNull(request.getHeader("Authorization"))
            assertNull(request.getHeader("Cookie"))
            server.enqueue(MockResponse().setResponseCode(503))
            assertTrue(runCatching { updates.check() }.isFailure)
            assertTrue(runCatching { updates.downloadUrl() }.isFailure)
        } finally { server.shutdown() }
    }

    @Test fun currentAndOlderManifestsNeverOfferDowngrades() = runBlocking {
        val server = MockWebServer(); server.start()
        try {
            val updates = AndroidUpdates(236, "0.4.0-beta.236", 36, manifestUrl = server.url("/latest.json"))
            for (code in listOf(236, 234)) {
                server.enqueue(MockResponse().setBody(manifest(code).toString()))
                assertEquals("current", updates.check().getString("kind"))
                assertTrue(runCatching { updates.downloadUrl() }.isFailure)
            }
        } finally { server.shutdown() }
    }

    @Test fun incompatibleAndroidRedirectsAndOversizedManifestsFailClosed() = runBlocking {
        val server = MockWebServer(); val other = MockWebServer(); server.start(); other.start()
        try {
            val updates = AndroidUpdates(236, "0.4.0-beta.236", 29, manifestUrl = server.url("/latest.json"))
            server.enqueue(MockResponse().setBody(manifest(minSdk = 30).toString()))
            assertTrue(runCatching { updates.check() }.isFailure)
            server.enqueue(MockResponse().setResponseCode(302).setHeader("Location", other.url("/redirect")))
            assertTrue(runCatching { updates.check() }.isFailure)
            assertEquals(0, other.requestCount)
            server.enqueue(MockResponse().setChunkedBody("x".repeat(65 * 1024), 1024))
            assertTrue(runCatching { updates.check() }.isFailure)
            assertTrue(runCatching { updates.downloadUrl() }.isFailure)
        } finally { server.shutdown(); other.shutdown() }
    }

    @Test fun manifestCannotOpenAnArbitraryHostProtocolPathOrApplication() {
        val invalidUrls = listOf("http://trlka.com/downloads/android/Trlka_0.4.0-beta.237_android.apk",
            "https://evil.example/downloads/android/Trlka_0.4.0-beta.237_android.apk",
            "https://trlka.com.evil.example/downloads/android/Trlka_0.4.0-beta.237_android.apk",
            "https://trlka.com:444/downloads/android/Trlka_0.4.0-beta.237_android.apk",
            "https://user@trlka.com/downloads/android/Trlka_0.4.0-beta.237_android.apk",
            "https://trlka.com/downloads/android/Trlka_0.4.0-beta.234_android.apk",
            "https://trlka.com/downloads/android/Trlka_0.4.0-beta.237_android.apk?redirect=evil",
            "intent://install/anything", "file:///sdcard/other.apk")
        invalidUrls.forEach { url -> assertTrue(url, runCatching { AndroidRelease.parse(manifest().put("downloadUrl", url)) }.isFailure) }
        assertTrue(runCatching { AndroidRelease.parse(manifest().put("packageName", "another.app")) }.isFailure)
        assertTrue(runCatching { AndroidRelease.parse(manifest().put("sha256", "invalid")) }.isFailure)
        assertTrue(runCatching { AndroidRelease.parse(manifest().put("schemaVersion", 2)) }.isFailure)
    }
}
