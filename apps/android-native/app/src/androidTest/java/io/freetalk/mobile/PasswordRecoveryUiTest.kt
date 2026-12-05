package io.freetalk.mobile

import androidx.activity.compose.setContent
import androidx.compose.material3.MaterialTheme
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import kotlinx.coroutines.CompletableDeferred
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test

/** Isolated UI callbacks: these tests never request a real email or use real codes. */
class PasswordRecoveryUiTest {
    @get:Rule val compose = createAndroidComposeRule<DesignPreviewActivity>()

    private fun show(send: suspend (String) -> Unit = {}, reset: suspend (String, String, String) -> Unit = { _, _, _ -> }) {
        compose.runOnIdle {
            MobilePreferences.language = "ru"
            compose.activity.setContent {
                MaterialTheme(colorScheme = colors, typography = freeTalkTypography) {
                    PasswordRecoveryContent(send, reset) {}
                }
            }
        }
        compose.onAllNodes(hasSetTextAction()).onFirst().performTextInput(" Test@example.test ")
        androidx.test.espresso.Espresso.closeSoftKeyboard()
    }

    private fun enterExistingCode() {
        compose.onNodeWithText("У меня уже есть код").performClick()
        compose.onAllNodes(hasSetTextAction())[1].performTextInput("001234")
        compose.onAllNodes(hasSetTextAction())[2].performTextInput("Password1234")
        androidx.test.espresso.Espresso.closeSoftKeyboard()
    }

    @Test fun duplicateCallbacksBeforeRecompositionSendOnceAndFreezeThePendingEmail() {
        val pending = CompletableDeferred<Unit>()
        val emails = mutableListOf<String>()
        show(send = { email -> emails += email; pending.await() })
        val click = compose.onNodeWithText("Отправить код").fetchSemanticsNode().config[SemanticsActions.OnClick].action!!
        compose.runOnIdle { click(); click() }
        compose.waitUntil { emails.size == 1 }
        compose.onAllNodes(hasSetTextAction()).onFirst().assertIsNotEnabled()
        compose.onNodeWithText("У меня уже есть код").assertIsNotEnabled()
        assertEquals(listOf("test@example.test"), emails)
        compose.runOnIdle { pending.complete(Unit) }
        compose.onNodeWithText("Если аккаунт существует, код отправлен на почту.").assertIsDisplayed()
        compose.onNodeWithText("Новый код через", substring = true).assertIsNotEnabled()
    }

    @Test fun failedResendRetainsTheCodeAndDoesNotBlockImmediatePasswordReset() {
        val submitted = mutableListOf<List<String>>()
        show(send = { throw ApiException("RATE_LIMITED", "Too many", 429, 3600) },
            reset = { email, code, password -> submitted += listOf(email, code, password) })
        enterExistingCode()
        compose.onNodeWithText("Отправить новый код").performClick()
        compose.onNodeWithText("Слишком много запросов. Попробуйте позже.").assertIsDisplayed()
        compose.onAllNodes(hasSetTextAction())[1].assertTextEquals("001234")
        compose.onNodeWithText("Сохранить пароль").assertIsEnabled().performClick()
        compose.waitUntil { submitted.size == 1 }
        assertEquals(listOf("test@example.test", "001234", "Password1234"), submitted.single())
    }

    @Test fun onlySuccessfulResendClearsTheOldCode() {
        show()
        enterExistingCode()
        compose.onNodeWithText("Отправить новый код").performClick()
        compose.onNodeWithText("Если аккаунт существует, код отправлен на почту.").assertIsDisplayed()
        compose.onAllNodes(hasSetTextAction())[1].assertTextEquals("")
        compose.onNodeWithText("Сохранить пароль").assertIsNotEnabled()
    }

    @Test fun anInvalidTokenNeverClaimsThatTheUserHasMadeTooManyAttempts() {
        show(reset = { _, _, _ -> throw ApiException("INVALID_TOKEN", "Invalid", 400) })
        enterExistingCode()
        compose.onNodeWithText("Сохранить пароль").performClick()
        compose.onNodeWithText("Код не подошёл. Проверьте код из последнего письма.").assertIsDisplayed()
        compose.onAllNodesWithText("исчерпаны", substring = true).assertCountEquals(0)
        compose.onAllNodesWithText("Слишком много", substring = true).assertCountEquals(0)
        compose.onNodeWithText("Сохранить пароль").assertIsEnabled()
    }

    @Test fun changingTheCanonicalEmailClearsItsCodeWithoutResettingTheSendCooldown() {
        show()
        enterExistingCode()
        compose.onAllNodes(hasSetTextAction()).onFirst().performTextReplacement(" test@EXAMPLE.test ")
        compose.onAllNodes(hasSetTextAction())[1].assertTextEquals("001234")
        androidx.test.espresso.Espresso.closeSoftKeyboard()
        compose.onNodeWithText("Отправить новый код").performClick()
        compose.onNodeWithText("Если аккаунт существует, код отправлен на почту.").assertIsDisplayed()
        compose.onAllNodes(hasSetTextAction())[1].performTextInput("001234")
        compose.onAllNodes(hasSetTextAction()).onFirst().performTextReplacement("another@example.test")
        androidx.test.espresso.Espresso.closeSoftKeyboard()
        compose.onAllNodes(hasSetTextAction()).assertCountEquals(1)
        compose.onNodeWithText("Новый код через", substring = true).assertIsNotEnabled()
        compose.onNodeWithText("У меня уже есть код").performClick()
        compose.onAllNodes(hasSetTextAction())[1].assertTextEquals("")
        compose.onNodeWithText("Сохранить пароль").assertIsNotEnabled()
    }
}
