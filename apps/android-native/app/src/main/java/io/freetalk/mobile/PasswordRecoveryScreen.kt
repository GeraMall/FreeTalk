package io.freetalk.mobile

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.coroutines.delay

@Composable
internal fun PasswordRecoveryScreen(api: FreeTalkApi, onBack: () -> Unit) {
    PasswordRecoveryContent(api::forgotPassword, api::resetPassword, onBack)
}

@Composable
internal fun PasswordRecoveryContent(
    sendCode: suspend (String) -> Unit,
    resetPassword: suspend (String, String, String) -> Unit,
    onBack: () -> Unit,
) {
    DarkAuthControls {

        var email by rememberSaveable { mutableStateOf("") }; var token by remember { mutableStateOf("") }
        var password by remember { mutableStateOf("") }; var message by remember { mutableStateOf("") }
        var sent by rememberSaveable { mutableStateOf(false) }; var busy by remember { mutableStateOf(false) }
        var sendBlockedUntil by rememberSaveable { mutableLongStateOf(0L) }
        var resetBlockedUntil by rememberSaveable { mutableLongStateOf(0L) }
        val gate = remember { RecoveryRequestGate(sendBlockedUntil, resetBlockedUntil, now = { android.os.SystemClock.elapsedRealtime() }) }
        var cooldownVersion by remember { mutableIntStateOf(0) }
        var tick by remember { mutableIntStateOf(0) }
        val sendWait = remember(cooldownVersion, tick) { gate.remainingSeconds(RecoveryAction.SEND) }
        val resetWait = remember(cooldownVersion, tick) { gate.remainingSeconds(RecoveryAction.RESET) }
        val scope = rememberCoroutineScope()
        LaunchedEffect(cooldownVersion) {
            while (gate.remainingSeconds(RecoveryAction.SEND) > 0 || gate.remainingSeconds(RecoveryAction.RESET) > 0) {
                delay(1000)
                tick++
            }
        }
        fun waitLabel(source: String, seconds: Int) =
            MobileTranslations.text(source, MobilePreferences.language).replace("{seconds}", seconds.toString())
        fun failure(error: Exception, invalidCode: Boolean = false): String = when {
            error is ApiException && error.status == 429 -> "Слишком много запросов. Попробуйте позже."
            invalidCode && error is ApiException && error.code == "INVALID_TOKEN" ->
                "Код не подошёл. Проверьте код из последнего письма."
            error is ApiException -> error.message.orEmpty()
            invalidCode -> "Не удалось изменить пароль. Повторите попытку."
            else -> "Не удалось отправить код. Проверьте соединение и повторите попытку."
        }
        BackHandler(onBack = onBack)
        Column(Modifier.fillMaxSize().background(androidx.compose.ui.graphics.Color(0xFF060C14)).safeDrawingPadding().imePadding().verticalScroll(rememberScrollState()).padding(20.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            WebTextButton(onClick = onBack) { MobileText("Назад ко входу") }
            MobileText("Восстановление пароля", fontSize = 26.sp, fontWeight = FontWeight.Bold)
            WebTextField(email, {
                if (it.trim().lowercase() != email.trim().lowercase()) { token = ""; sent = false }
                email = it; message = ""
            }, enabled = !busy, label = { MobileText("Почта") }, singleLine = true, modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(12.dp))
            WebButton(onClick = {
                if (!AuthValidation.email(email) || !gate.tryStart(RecoveryAction.SEND)) return@WebButton
                val requestedEmail = email.trim().lowercase()
                busy = true; message = ""
                scope.launch {
                    var wait = 0
                    try {
                        sendCode(requestedEmail)
                        sent = true; token = ""; wait = 60
                        message = "Если аккаунт существует, код отправлен на почту."
                    } catch (e: CancellationException) { throw e } catch (e: Exception) {
                        if (e is ApiException && e.status == 429) wait = e.retryAfterSeconds ?: 60
                        message = failure(e)
                    } finally {
                        gate.finish(RecoveryAction.SEND, wait)
                        sendBlockedUntil = gate.deadline(RecoveryAction.SEND)
                        busy = false; cooldownVersion++
                    }
                }
            }, enabled = !busy && sendWait == 0 && AuthValidation.email(email)) {
                if (sendWait > 0) MobileText(waitLabel("Новый код через {seconds} с", sendWait), localize = false)
                else MobileText(if (sent) "Отправить новый код" else "Отправить код")
            }
            WebTextButton(onClick = { sent = true; message = "" }, enabled = !busy && AuthValidation.email(email)) { MobileText("У меня уже есть код") }
            if (sent) {
                MobileText("Код действует 20 минут. Новый код заменяет предыдущий.", fontSize = 13.sp, color = androidx.compose.ui.graphics.Color(0xFF9AABC1))
                WebTextField(token, { token = normalizedRecoveryCode(it) }, enabled = !busy, label = { MobileText("Код из письма") }, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number), singleLine = true, modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(12.dp))
                WebTextField(password, { password = it }, enabled = !busy, label = { MobileText("Новый пароль") }, visualTransformation = PasswordVisualTransformation(), singleLine = true, modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(12.dp))
                WebButton(onClick = {
                    if (!AuthValidation.email(email) || !AuthValidation.password(password) || token.length != 6 || !gate.tryStart(RecoveryAction.RESET)) return@WebButton
                    val requestedEmail = email.trim().lowercase(); val requestedToken = token; val requestedPassword = password
                    busy = true; message = ""
                    scope.launch {
                    var wait = 0
                    try { resetPassword(requestedEmail, requestedToken, requestedPassword); password = ""; message = "Пароль обновлён. Можно вернуться ко входу." }
                    catch (e: CancellationException) { throw e } catch (e: Exception) {
                        if (e is ApiException && e.status == 429) wait = e.retryAfterSeconds ?: 60
                        message = failure(e, invalidCode = true)
                    } finally {
                        gate.finish(RecoveryAction.RESET, wait)
                        resetBlockedUntil = gate.deadline(RecoveryAction.RESET)
                        busy = false; cooldownVersion++
                    }
                } }, enabled = !busy && resetWait == 0 && AuthValidation.email(email) && AuthValidation.password(password) && token.length == 6) {
                    if (resetWait > 0) MobileText(waitLabel("Повторить через {seconds} с", resetWait), localize = false)
                    else MobileText("Сохранить пароль")
                }
                MobileText("От 10 символов, хотя бы одна буква и цифра.", fontSize = 13.sp, color = androidx.compose.ui.graphics.Color(0xFF9AABC1))
            }
            if (message.isNotBlank()) MobileText(message, color = androidx.compose.ui.graphics.Color(0xFF9AABC1), fontSize = 13.sp)
        }
    }
}
