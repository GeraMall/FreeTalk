package io.freetalk.mobile

import java.io.ByteArrayOutputStream
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject

/** Public APK discovery only. Android/browser own download and installation consent. */
internal class AndroidUpdates(
    private val currentCode: Int,
    private val currentVersion: String,
    private val sdk: Int,
    private val client: OkHttpClient = OkHttpClient.Builder()
        .callTimeout(12, TimeUnit.SECONDS).connectTimeout(8, TimeUnit.SECONDS)
        .followRedirects(false).followSslRedirects(false).build(),
    private val manifestUrl: HttpUrl = "https://trlka.com/downloads/android/latest.json".toHttpUrl(),
) {
    private val lock = Mutex()
    private var pending: AndroidRelease? = null

    suspend fun check(): JSONObject = lock.withLock {
        pending = null
        val release = withContext(Dispatchers.IO) {
            client.newCall(Request.Builder().url(manifestUrl).header("Accept", "application/json").build())
                .execute().use { response ->
                    check(response.isSuccessful) { "Не удалось проверить обновления" }
                    val body = checkNotNull(response.body)
                    require(body.contentLength() <= 64 * 1024) { "Некорректный ответ сервера обновлений" }
                    val bytes = ByteArrayOutputStream()
                    body.byteStream().use { copyBounded(it, bytes, 64L * 1024) }
                    AndroidRelease.parse(JSONObject(bytes.toString("UTF-8")))
                }
        }
        if (release.versionCode <= currentCode) JSONObject().put("kind", "current").put("version", currentVersion)
        else {
            if (release.minSdk > sdk) throw ApiException("UPDATE_ANDROID_VERSION", "Для этой версии требуется более новая версия Android", 409)
            pending = release
            JSONObject().put("kind", "available").put("version", release.versionName).put("notes", release.notes)
        }
    }

    suspend fun downloadUrl(): String = lock.withLock {
        checkNotNull(pending) { "Сначала проверьте наличие обновлений." }.downloadUrl
    }
}

internal data class AndroidRelease(
    val versionCode: Int, val versionName: String, val minSdk: Int,
    val downloadUrl: String, val sha256: String, val notes: String,
) {
    companion object {
        fun parse(json: JSONObject): AndroidRelease {
            require(json.getInt("schemaVersion") == 1)
            require(json.getString("packageName") == "io.freetalk.mobile")
            val code = json.getInt("versionCode")
            val version = json.getString("versionName")
            val minSdk = json.getInt("minSdk")
            require(code > 0 && minSdk in 29..100)
            require(Regex("[0-9]+\\.[0-9]+\\.[0-9]+(?:-beta\\.[0-9]+)?").matches(version))
            val url = json.getString("downloadUrl").toHttpUrl()
            require(url.scheme == "https" && url.host == "trlka.com" && url.port == 443)
            require(url.username.isEmpty() && url.password.isEmpty() && url.query == null && url.fragment == null)
            require(url.encodedPath == "/downloads/android/Trlka_${version}_android.apk")
            val hash = json.getString("sha256")
            require(Regex("[a-f0-9]{64}").matches(hash))
            val notes = json.optString("notes")
            require(notes.length <= 8000)
            return AndroidRelease(code, version, minSdk, url.toString(), hash, notes)
        }
    }
}
