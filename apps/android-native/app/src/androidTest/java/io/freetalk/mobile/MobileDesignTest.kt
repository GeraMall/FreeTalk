package io.freetalk.mobile

import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.graphics.toPixelMap
import org.junit.Rule
import org.junit.Test
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.*
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier

class MobileDesignTest {
    @get:Rule val compose = createAndroidComposeRule<DesignPreviewActivity>()
    private fun show(name: String) { compose.activity.runOnUiThread { compose.activity.screen = name }; compose.waitForIdle() }

    @Test fun composerMediaMenuKeepsGifStickersAndTypingAvailableWithKeyboard() {
        val text = mutableStateOf("")
        var gifs = 0
        var stickers = 0
        compose.runOnIdle {
            compose.activity.setContent {
                MaterialTheme(colorScheme = colors, typography = freeTalkTypography) {
                    Box(Modifier.fillMaxSize().safeDrawingPadding().imePadding(), contentAlignment = Alignment.BottomCenter) {
                        MobileComposer(text.value, { text.value = it }, false, onAttach = {},
                            onGif = { gifs++ }, onSticker = { stickers++ }, onSend = {})
                    }
                }
            }
        }
        compose.onNode(hasSetTextAction()).performClick().performTextInput("Пишу во время звонка")
        compose.onNodeWithContentDescription("GIF и стикеры").assertIsDisplayed().performClick()
        compose.onNodeWithText("GIF").assertIsDisplayed().performClick()
        compose.onNodeWithContentDescription("GIF и стикеры").performClick()
        compose.onNodeWithText("Стикеры").assertIsDisplayed().performClick()
        org.junit.Assert.assertEquals(1, gifs)
        org.junit.Assert.assertEquals(1, stickers)
        org.junit.Assert.assertEquals("Пишу во время звонка", text.value)
        compose.onNodeWithContentDescription("Отправить").assertIsDisplayed()
        compose.onNodeWithContentDescription("Эмодзи").assertIsDisplayed()
        captureCallPreview("composer-keyboard")
        androidx.test.espresso.Espresso.closeSoftKeyboard()
    }

    @Test fun directVoiceUsesACircleAndAdditionalParticipantsUseCompactRows() {
        show("direct-call")
        compose.onNodeWithTag("call-voice-avatar").assertIsDisplayed()
        compose.onAllNodesWithText("Макс").onFirst().assertIsDisplayed()
        captureCallPreview("direct-voice")
        show("group-call")
        compose.onNodeWithTag("call-voice-avatar").assertDoesNotExist()
        val first = compose.onNodeWithTag("call-participant-11111111-1111-4111-8111-111111111111").fetchSemanticsNode().boundsInRoot
        val second = compose.onNodeWithTag("call-participant-${DesignPreviewActivity.PREVIEW_PEER_ID}").fetchSemanticsNode().boundsInRoot
        org.junit.Assert.assertEquals(first.width, second.width, .1f)
        org.junit.Assert.assertEquals(first.height, second.height, .1f)
        org.junit.Assert.assertTrue(second.top >= first.bottom)
        org.junit.Assert.assertTrue(first.width > first.height * 2)
        compose.onNodeWithContentDescription("Микрофон").assertIsDisplayed()
        compose.onNodeWithContentDescription("Камера").assertIsDisplayed()
        compose.onNodeWithContentDescription("Игры").assertIsDisplayed()
        compose.onNodeWithText("Выйти").assertIsDisplayed()
        captureCallPreview("group-voice")
    }

    private fun captureCallPreview(name: String) {
        val instrumentation = androidx.test.platform.app.InstrumentationRegistry.getInstrumentation()
        compose.waitForIdle()
        instrumentation.waitForIdleSync()
        android.os.SystemClock.sleep(650)
        val directory = java.io.File(instrumentation.targetContext.getExternalFilesDir(null), "calls235").apply { mkdirs() }
        val bitmap = instrumentation.uiAutomation.takeScreenshot()
        java.io.File(directory, "$name.png").outputStream().use { bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it) }
        bitmap.recycle()
    }

    @Test fun botHeaderBackAndProfileRemainAvailableAfterKeyboard() {
        show("chats")
        compose.onNodeWithText("Уведомления и помощь").performClick()
        compose.onNodeWithContentDescription("Профиль бота").assertIsDisplayed().performClick()
        compose.onNodeWithText("TRLKA · БОТ").assertIsDisplayed()
        androidx.test.espresso.Espresso.pressBack()
        compose.waitForIdle()
        compose.onNode(hasSetTextAction() and hasText("Сообщение или /help")).performClick().performTextInput("Привет")
        androidx.test.espresso.Espresso.closeSoftKeyboard()
        compose.waitForIdle()
        compose.onNodeWithContentDescription("Назад к чатам").assertIsDisplayed().performClick()
        compose.onNodeWithText("Поиск по чатам").assertIsDisplayed()
    }
    @Test fun conversationBackAndSettingsNavigation() {
        show("conversation")
        compose.onNodeWithText("Привет! Как дела?", substring = true).assertIsDisplayed()
        compose.onNodeWithContentDescription("Назад").performClick()
        compose.onNodeWithText("Поиск по чатам").assertIsDisplayed()
        show("settings")
        SharedSettingsUi.click("Чаты")
        SharedSettingsUi.wait("Размер текста сообщений")
        SharedSettingsUi.back()
        SharedSettingsUi.wait("Видео и звуки")
    }
    @Test fun callTilesExpandAndReturnAndCallCanBeMinimized() {
        show("video")
        compose.onNodeWithText("Макс").performClick()
        compose.onNodeWithContentDescription("Вернуться к участникам").assertIsDisplayed().performClick()
        compose.onNodeWithContentDescription("Свернуть звонок").performClick()
        compose.onNodeWithText("Перейти к звонку").assertIsDisplayed()
        compose.onNodeWithText("Чаты").performClick()
        compose.onNodeWithText("Поиск по чатам").assertIsDisplayed()
    }
    @Test fun callChatCanBeOpenedAndTypedIntoWithoutLeavingTheCallView() {
        show("call")
        compose.onNodeWithText("Чат").performClick()
        compose.onNodeWithText("Перейти к звонку").assertIsDisplayed()
        compose.onNode(hasSetTextAction() and hasText("Написать сообщение…")).performClick().performTextInput("Пишу во время звонка")
        androidx.test.espresso.Espresso.closeSoftKeyboard()
        compose.onNodeWithText("Перейти к звонку").performClick()
        compose.onNodeWithContentDescription("Микрофон").assertIsDisplayed()
        compose.onNodeWithText("Чат").assertIsDisplayed()
    }
    @Test fun passwordVisibilityCanBeToggled() {
        show("login")
        compose.onNodeWithContentDescription("Показать пароль").performClick()
        compose.onNodeWithContentDescription("Скрыть пароль").assertIsDisplayed().performClick()
    }
    @Test fun loginBrandStaysLegibleInLightTheme() {
        val previousTheme = MobilePreferences.theme
        try {
            compose.activity.runOnUiThread { MobilePreferences.theme = "light" }
            show("login")
            val pixels = compose.onNodeWithText("TRLKA").captureToImage().toPixelMap()
            var bright = 0
            for (y in 0 until pixels.height) for (x in 0 until pixels.width) {
                val pixel = pixels[x, y]
                if (pixel.red > .85f && pixel.green > .85f && pixel.blue > .85f) bright++
            }
            org.junit.Assert.assertTrue("Login wordmark must remain white on its dark background", bright > pixels.width * pixels.height * .05f)
        } finally {
            compose.activity.runOnUiThread { MobilePreferences.theme = previousTheme }
        }
    }
    @Test fun groupFriendCanBeSelectedByTappingTheCheckbox() {
        show("chats")
        compose.onNodeWithContentDescription("Новый чат").performClick()
        compose.onNodeWithText("Создать группу").performClick()
        val checkbox = compose.onNode(isToggleable(), useUnmergedTree = true)
        checkbox.assertIsOff().performTouchInput { click() }
        checkbox.assertIsOn()
    }
    @Test fun roomChatHasCompactActionsWithoutReadersOrPinning() {
        show("room-chat")
        compose.onNodeWithText("Привет в комнате").performTouchInput { longClick() }
        compose.onNodeWithText("Копировать текст").assertIsDisplayed()
        compose.onNodeWithText("Изменить").assertIsDisplayed()
        compose.onNodeWithText("Закрепить").assertDoesNotExist()
        compose.onNodeWithText("Выделить").assertDoesNotExist()
    }
    @Test fun bundledTabletLoadsWithoutAccountOrNetwork() {
        show("tablet")
        val automation = androidx.test.platform.app.InstrumentationRegistry.getInstrumentation().uiAutomation
        fun hasText(node: android.view.accessibility.AccessibilityNodeInfo?, text: String): Boolean {
            if (node == null) return false
            if (node.text?.toString()?.contains(text) == true) return true
            return (0 until node.childCount).any { hasText(node.getChild(it), text) }
        }
        compose.waitUntil(20_000) { hasText(automation.rootInActiveWindow, "Шахматы") }
        org.junit.Assert.assertTrue(hasText(automation.rootInActiveWindow, "Сапёр"))
    }
}
