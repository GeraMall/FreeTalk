#[cfg(target_os = "macos")]
mod account_socket;
#[cfg(desktop)]
mod chat_downloads;
#[cfg(desktop)]
mod diagnostics;
#[cfg(desktop)]
mod food_webview;
#[cfg(desktop)]
mod macos_call_notifications;
#[cfg(desktop)]
mod macos_screen_audio;
mod secure_session;
#[cfg(desktop)]
mod native_auth;
mod signaling;
#[cfg(desktop)]
mod video_player;
#[cfg(desktop)]
mod windows_screen;

#[cfg(desktop)]
#[derive(Default)]
struct CallPopoutTransitionState(std::sync::atomic::AtomicBool);

/// Internal windows share one WebView2 profile. Its environment options must
/// match, otherwise creating the next window fails with ERROR_INVALID_STATE.
#[cfg(desktop)]
fn internal_webview<'a, M: tauri::Manager<tauri::Wry>>(
    manager: &'a M,
    label: &str,
    url: tauri::WebviewUrl,
) -> tauri::WebviewWindowBuilder<'a, tauri::Wry, M> {
    let builder = tauri::WebviewWindowBuilder::new(manager, label, url);
    #[cfg(target_os = "windows")]
    let builder = builder.additional_browser_args(
        // Preserve Wry's UI/autoplay defaults alongside the background policy.
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows",
    );
    if let Some(directory) = std::env::var_os("FREETALK_WEBVIEW_DATA_DIR") {
        builder.data_directory(std::path::PathBuf::from(directory))
    } else {
        builder
    }
}

#[cfg(desktop)]
fn log_call_popout(app: &tauri::AppHandle, event: &str) {
    use std::io::Write;
    use tauri::Manager;

    let Ok(directory) = app.path().app_log_dir() else {
        return;
    };
    let _ = std::fs::create_dir_all(&directory);
    let path = directory.join("call-popout.log");
    if path
        .metadata()
        .map(|metadata| metadata.len() > 256 * 1024)
        .unwrap_or(false)
    {
        let _ = std::fs::remove_file(&path);
    }
    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis())
        .unwrap_or_default();
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        let _ = writeln!(file, "{{\"timestampMs\":{timestamp},\"event\":{event:?}}}");
    }
}

#[cfg(desktop)]
#[tauri::command]
fn macos_screen_audio_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, macos_screen_audio::MacosScreenAudioState>,
) -> Result<(), String> {
    macos_screen_audio::start(app, &state)
}

#[cfg(desktop)]
#[tauri::command]
fn macos_screen_audio_stop(
    state: tauri::State<'_, macos_screen_audio::MacosScreenAudioState>,
) -> Result<(), String> {
    macos_screen_audio::stop(&state)
}

#[cfg(desktop)]
#[tauri::command]
fn open_chat_link(app: tauri::AppHandle, url: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;

    let url = tauri::Url::parse(&url).map_err(|_| "Invalid link")?;
    if !matches!(url.scheme(), "http" | "https") || url.host().is_none() {
        return Err("Only HTTP and HTTPS links can be opened".into());
    }
    app.opener()
        .open_url(url.as_str(), None::<&str>)
        .map_err(|error| error.to_string())
}

#[cfg(desktop)]
#[tauri::command]
fn open_passkey_browser(app: tauri::AppHandle, challenge: Option<String>) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;

    let mut url = String::from("https://trlka.com/app/");
    if let Some(challenge) = challenge {
        if challenge.len() != 43
            || !challenge
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
        {
            return Err("Invalid passkey challenge".into());
        }
        url.push_str("#passkey=");
        url.push_str(&challenge);
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|error| error.to_string())
}

#[cfg(desktop)]
#[tauri::command]
fn open_recordings_directory(path: String) -> Result<(), String> {
    let directory = std::path::PathBuf::from(path);
    if !directory.is_dir() {
        return Err("recordings directory does not exist".to_string());
    }
    #[cfg(target_os = "windows")]
    let mut command = std::process::Command::new("explorer");
    #[cfg(target_os = "macos")]
    let mut command = std::process::Command::new("open");
    #[cfg(target_os = "linux")]
    let mut command = std::process::Command::new("xdg-open");
    command
        .arg(directory)
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[cfg(desktop)]
#[tauri::command]
fn recording_storage_available(path: String) -> Result<u64, String> {
    let mut directory = std::path::PathBuf::from(path);
    while !directory.exists() {
        if !directory.pop() {
            return Err("recordings volume is unavailable".to_string());
        }
    }
    fs2::available_space(directory).map_err(|error| error.to_string())
}

#[cfg(desktop)]
fn show_main_window(app: &tauri::AppHandle) {
    use tauri::Manager;
    if let Some(window) = app.get_webview_window("call-placeholder-window") {
        if window.is_visible().unwrap_or(false) {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
            return;
        }
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[cfg(desktop)]
fn persisted_window_state_flags() -> tauri_plugin_window_state::StateFlags {
    use tauri_plugin_window_state::StateFlags;
    StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED
}

#[cfg(desktop)]
fn fit_webview_to_window(webview: &tauri::Webview, window: &tauri::Window) -> Result<(), String> {
    let size = window.inner_size().map_err(|error| error.to_string())?;
    webview
        .set_bounds(tauri::Rect {
            position: tauri::Position::Physical(tauri::PhysicalPosition::new(0, 0)),
            size: tauri::Size::Physical(size),
        })
        .map_err(|error| error.to_string())?;
    // Existing WebViews can be reparented on Windows, but WebView2 may reject
    // changing auto-resize after the native controller has moved. Native resize
    // events below keep the reparented view in sync instead.
    Ok(())
}

#[cfg(desktop)]
#[tauri::command]
fn notification_overlay_show(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::{Manager, PhysicalPosition};

    let overlay = app
        .get_webview_window("notifications")
        .ok_or_else(|| "notification window is unavailable".to_string())?;
    let monitor = app
        .get_webview_window("main")
        .and_then(|window| window.current_monitor().ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());

    if let Some(monitor) = monitor {
        let work_area = monitor.work_area();
        let size = overlay.outer_size().map_err(|error| error.to_string())?;
        let x = work_area.position.x + work_area.size.width as i32 - size.width as i32 - 16;
        let y = work_area.position.y + work_area.size.height as i32 - size.height as i32 - 16;
        overlay
            .set_position(PhysicalPosition::new(x, y))
            .map_err(|error| error.to_string())?;
    }

    overlay.show().map_err(|error| error.to_string())
}

#[cfg(desktop)]
#[tauri::command]
fn notification_overlay_hide(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    let overlay = app
        .get_webview_window("notifications")
        .ok_or_else(|| "notification window is unavailable".to_string())?;
    overlay.hide().map_err(|error| error.to_string())
}

#[cfg(desktop)]
#[tauri::command]
fn notification_overlay_open_main(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    if let Some(overlay) = app.get_webview_window("notifications") {
        let _ = overlay.hide();
    }
    show_main_window(&app);
    Ok(())
}

#[cfg(desktop)]
#[tauri::command]
fn main_window_start_dragging(window: tauri::Window) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::{
            Foundation::{LPARAM, WPARAM},
            UI::{Input::KeyboardAndMouse::ReleaseCapture, WindowsAndMessaging::PostMessageW},
        };

        // Always move the caller's native HWND. While a call is detached the
        // visible shell is `call-placeholder-window`, not the hidden `main`
        // window, so resolving a hard-coded label moves the wrong window.
        let hwnd = window.hwnd().map_err(|error| error.to_string())?;
        unsafe {
            let _ = ReleaseCapture();
            // WM_NCLBUTTONDOWN = 0x00A1, HTCAPTION = 2.
            let _ = PostMessageW(Some(hwnd), 0x00A1, WPARAM(2), LPARAM(0));
        }
        Ok(())
    }

    #[cfg(not(target_os = "windows"))]
    {
        window.start_dragging().map_err(|error| error.to_string())
    }
}

#[cfg(desktop)]
fn restore_call_popout(app: &tauri::AppHandle) -> Result<(), String> {
    use tauri::{Emitter, Manager};

    let main_window = app
        .get_window("main")
        .ok_or_else(|| "main window is unavailable".to_string())?;
    let main_webview = app
        .get_webview("main")
        .ok_or_else(|| "main webview is unavailable".to_string())?;

    if let Some(placeholder) = app.get_webview_window("call-placeholder-window") {
        let _ = placeholder.emit("call-placeholder-hidden", ());
        let _ = placeholder.hide();
    }

    main_webview
        .reparent(&main_window)
        .map_err(|error| error.to_string())?;
    fit_webview_to_window(&main_webview, &main_window)?;
    if let Some(popout) = app.get_window("call-popout") {
        let _ = popout.set_fullscreen(false);
        let _ = popout.hide();
    }
    let _ = main_webview.emit("call-popout-restored", ());
    let _ = main_window.show();
    let _ = main_window.set_focus();
    Ok(())
}

#[cfg(desktop)]
fn open_call_popout(
    app: &tauri::AppHandle,
    caller: &tauri::WebviewWindow,
    expected_auth_epoch: u64,
) -> Result<(), String> {
    use tauri::{webview::Color, Emitter, Manager, WindowBuilder};

    // The command is scheduled after its response leaves the originating WebView.
    // A login/logout in that interval must not reveal the prior account's placeholder.
    secure_session::guard_call_owner_epoch(caller, expected_auth_epoch)
        .map_err(|error| error.code.to_owned())?;
    let main_window = app
        .get_window("main")
        .ok_or_else(|| "main window is unavailable".to_string())?;
    let main_webview = app
        .get_webview("main")
        .ok_or_else(|| "main webview is unavailable".to_string())?;
    let placeholder = app
        .get_webview_window("call-placeholder-window")
        .ok_or_else(|| "call placeholder window is unavailable".to_string())?;
    let main_position = main_window
        .outer_position()
        .map_err(|error| error.to_string())?;
    let main_size = main_window
        .inner_size()
        .map_err(|error| error.to_string())?;
    let main_maximized = main_window.is_maximized().unwrap_or(false);
    let _ = placeholder.unmaximize();
    placeholder
        .set_position(tauri::PhysicalPosition::new(
            main_position.x,
            main_position.y,
        ))
        .map_err(|error| error.to_string())?;
    placeholder
        .set_size(tauri::PhysicalSize::new(main_size.width, main_size.height))
        .map_err(|error| error.to_string())?;
    if main_maximized {
        placeholder.maximize().map_err(|error| error.to_string())?;
    }
    let popout = if let Some(window) = app.get_window("call-popout") {
        window
    } else {
        WindowBuilder::new(app, "call-popout")
            .title("Trlka — звонок")
            .inner_size(1180.0, 760.0)
            .min_inner_size(640.0, 480.0)
            .resizable(true)
            .maximizable(true)
            .minimizable(true)
            .closable(true)
            .center()
            .visible(false)
            .build()
            .map_err(|error| error.to_string())?
    };
    let background = Color(2, 8, 18, 255);
    let _ = main_window.set_background_color(Some(background));
    let _ = popout.set_background_color(Some(background));
    let _ = placeholder.set_background_color(Some(background));

    if let Err(error) = main_webview.reparent(&popout) {
        let _ = placeholder.hide();
        let _ = popout.hide();
        return Err(error.to_string());
    }
    if let Err(error) = fit_webview_to_window(&main_webview, &popout) {
        let _ = restore_call_popout(&app);
        return Err(error);
    }

    if let Err(error) = main_window.hide() {
        let _ = restore_call_popout(&app);
        return Err(error.to_string());
    }
    if let Err(error) = secure_session::guard_call_owner_epoch(caller, expected_auth_epoch) {
        let _ = restore_call_popout(&app);
        return Err(error.code.to_owned());
    }
    // The placeholder revalidates this explicit owner boundary before remounting its UI.
    // The global epoch-change event only tears down old UI; it never adopts another account.
    let _ = placeholder.emit(
        "call-placeholder-shown",
        serde_json::json!({ "authEpoch": expected_auth_epoch }),
    );
    if let Err(error) = placeholder.show() {
        let _ = restore_call_popout(&app);
        return Err(error.to_string());
    }
    if let Err(error) = popout.show() {
        let _ = restore_call_popout(&app);
        return Err(error.to_string());
    }
    let _ = popout.set_focus();
    Ok(())
}

#[cfg(desktop)]
fn schedule_call_popout_transition<F>(
    app: tauri::AppHandle,
    name: &'static str,
    transition: F,
) -> Result<(), String>
where
    F: FnOnce(&tauri::AppHandle) -> Result<(), String> + Send + 'static,
{
    use std::sync::atomic::Ordering;
    use tauri::{Emitter, Manager};

    let state = app.state::<CallPopoutTransitionState>();
    if state
        .0
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        log_call_popout(&app, &format!("{name}:ignored-already-running"));
        return Ok(());
    }

    log_call_popout(&app, &format!("{name}:scheduled"));
    std::thread::spawn(move || {
        // The command response must leave the originating WebView before that
        // same WebView is detached or reparented, otherwise WebView2 can deadlock.
        std::thread::sleep(std::time::Duration::from_millis(40));
        let transition_app = app.clone();
        let schedule_result = app.run_on_main_thread(move || {
            log_call_popout(&transition_app, &format!("{name}:started"));
            match transition(&transition_app) {
                Ok(()) => log_call_popout(&transition_app, &format!("{name}:completed")),
                Err(error) => {
                    log_call_popout(&transition_app, &format!("{name}:failed:{error}"));
                    let _ = transition_app.emit("call-popout-error", error);
                }
            }
            transition_app
                .state::<CallPopoutTransitionState>()
                .0
                .store(false, Ordering::Release);
        });
        if let Err(error) = schedule_result {
            log_call_popout(&app, &format!("{name}:schedule-failed:{error}"));
            app.state::<CallPopoutTransitionState>()
                .0
                .store(false, Ordering::Release);
            let _ = app.emit("call-popout-error", error.to_string());
        }
    });
    Ok(())
}

#[cfg(desktop)]
#[tauri::command]
fn call_popout_open(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    expected_auth_epoch: u64,
) -> Result<(), String> {
    secure_session::guard_call_owner_epoch(&window, expected_auth_epoch)
        .map_err(|error| error.code.to_owned())?;
    schedule_call_popout_transition(app, "open", move |app| {
        open_call_popout(app, &window, expected_auth_epoch)
    })
}

#[cfg(desktop)]
#[tauri::command]
fn call_popout_restore(app: tauri::AppHandle) -> Result<(), String> {
    schedule_call_popout_transition(app, "restore", restore_call_popout)
}

#[cfg(desktop)]
#[tauri::command]
fn call_popout_set_fullscreen(app: tauri::AppHandle, fullscreen: bool) -> Result<(), String> {
    use tauri::Manager;

    let popout = app
        .get_window("call-popout")
        .ok_or_else(|| "call popout window is unavailable".to_string())?;
    popout
        .set_fullscreen(fullscreen)
        .map_err(|error| error.to_string())
}

#[cfg(desktop)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            use tauri::Manager;
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(persisted_window_state_flags())
                .build(),
        )
        .manage(signaling::NativeSignalingState::default())
        .manage(macos_screen_audio::MacosScreenAudioState::default())
        .manage(windows_screen::State::default())
        .manage(CallPopoutTransitionState::default())
        .manage(chat_downloads::DownloadState::default())
        .invoke_handler(tauri::generate_handler![
            chat_downloads::chat_download_begin,
            chat_downloads::chat_download_append,
            chat_downloads::chat_download_finish,
            chat_downloads::chat_download_abort,
            chat_downloads::chat_download_reveal,
            video_player::prepare_video_player,
            open_chat_link,
            open_passkey_browser,
            food_webview::food_vendor_open_browser,
            food_webview::food_vendor_view,
            food_webview::food_vendor_browser_action,
            diagnostics::save_connection_diagnostics,
            signaling::signaling_connect,
            signaling::signaling_receive,
            signaling::signaling_send,
            signaling::signaling_close,
            macos_call_notifications::macos_call_notifications_configure,
            macos_call_notifications::macos_call_notifications_permission,
            macos_call_notifications::macos_call_notifications_resolve,
            secure_session::secure_session_set,
            secure_session::secure_session_get,
            secure_session::secure_session_clear,
            secure_session::session_native_state,
            secure_session::session_native_access,
            secure_session::session_native_begin_login,
            secure_session::session_native_commit_login,
            secure_session::session_native_bind_user,
            secure_session::session_native_clear,
            macos_screen_audio_start,
            macos_screen_audio_stop,
            windows_screen::windows_screen_sources,
            windows_screen::windows_screen_thumbnail,
            windows_screen::windows_screen_start,
            windows_screen::windows_screen_stop,
            windows_screen::windows_screen_offer,
            windows_screen::windows_screen_answer,
            windows_screen::windows_screen_ice,
            windows_screen::windows_screen_close_peer,
            windows_screen::windows_screen_restart_peer,
            open_recordings_directory,
            recording_storage_available,
            notification_overlay_show,
            notification_overlay_hide,
            notification_overlay_open_main,
            main_window_start_dragging,
            call_popout_open,
            call_popout_restore,
            call_popout_set_fullscreen
        ])
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            use tauri::Manager;
            #[cfg(target_os = "macos")]
            macos_call_notifications::initialize(app.handle());

            let first_launch_marker = app
                .path()
                .app_config_dir()?
                .join("window-state-initialized");
            let first_launch = !first_launch_marker.exists();
            // Only a new desktop profile gets this default. Never overwrite an
            // existing user's OS autostart choice during an application update.
            if first_launch {
                use tauri_plugin_autostart::ManagerExt;
                if let Err(error) = app.autolaunch().enable() {
                    eprintln!("Could not enable first-launch autostart: {error}");
                }
            }
            let mut window =
                internal_webview(app, "main", tauri::WebviewUrl::App("index.html".into()))
                    .title("Trlka")
                    .inner_size(1454.0, 903.0)
                    .min_inner_size(797.0, 714.0)
                    .resizable(true)
                    .maximizable(true)
                    .minimizable(true)
                    .closable(true)
                    .maximized(first_launch)
                    .center();

            #[cfg(target_os = "windows")]
            {
                window = window.decorations(false);
            }

            #[cfg(target_os = "macos")]
            {
                // These are logical points. Leave room for the menu bar and Dock.
                window = window
                    .inner_size(1120.0, 690.0)
                    .min_inner_size(780.0, 520.0)
                    .maximized(false)
                    .background_throttling(
                        tauri::utils::config::BackgroundThrottlingPolicy::Disabled,
                    );
            }

            let main_window = window.build()?;

            let _notification_window = internal_webview(
                app,
                "notifications",
                tauri::WebviewUrl::App("index.html?notification-overlay=1".into()),
            )
            .title("Trlka notifications")
            .inner_size(390.0, 380.0)
            .resizable(false)
            .maximizable(false)
            .minimizable(false)
            .closable(false)
            .decorations(false)
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .focused(false)
            .focusable(false)
            .shadow(false)
            .visible(false)
            .build()?;

            let mut placeholder_window = internal_webview(
                app,
                "call-placeholder-window",
                tauri::WebviewUrl::App("index.html?call-placeholder=1".into()),
            )
            .title("Trlka")
            .inner_size(1454.0, 903.0)
            .min_inner_size(797.0, 714.0)
            .resizable(true)
            .maximizable(true)
            .minimizable(true)
            .closable(true)
            .visible(false);
            #[cfg(target_os = "windows")]
            {
                placeholder_window = placeholder_window.decorations(false);
            }
            let _placeholder_window = placeholder_window.build()?;

            if first_launch {
                if let Some(parent) = first_launch_marker.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                let _ = std::fs::write(&first_launch_marker, b"1");
                let _ = main_window.maximize();
            }

            #[cfg(desktop)]
            {
                use tauri::{
                    menu::{Menu, MenuItem},
                    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
                };

                let open = MenuItem::with_id(app, "open", "Открыть Trlka", true, None::<&str>)?;
                let quit = MenuItem::with_id(app, "quit", "Выйти полностью", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&open, &quit])?;
                let mut tray = TrayIconBuilder::with_id("freetalk-tray")
                    .tooltip("Trlka — работает в фоне")
                    .menu(&menu)
                    .show_menu_on_left_click(false)
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        "open" => show_main_window(app),
                        "quit" => app.exit(0),
                        _ => {}
                    })
                    .on_tray_icon_event(|tray, event| {
                        if let TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } = event
                        {
                            show_main_window(tray.app_handle());
                        }
                    });
                if let Some(icon) = app.default_window_icon() {
                    tray = tray.icon(icon.clone());
                }
                tray.build(app)?;
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Resized(size) = event {
                use tauri::Manager;

                let app = window.app_handle();
                let webview = match window.label() {
                    "call-popout" => app.get_webview("main"),
                    _ => None,
                };
                if let Some(webview) = webview {
                    let _ = webview.set_bounds(tauri::Rect {
                        position: tauri::Position::Physical(tauri::PhysicalPosition::new(0, 0)),
                        size: tauri::Size::Physical(*size),
                    });
                }
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                use tauri::Manager;
                use tauri_plugin_window_state::AppHandleExt;

                if matches!(window.label(), "call-popout" | "call-placeholder-window") {
                    api.prevent_close();
                    let _ = schedule_call_popout_transition(
                        window.app_handle().clone(),
                        "restore-close-requested",
                        restore_call_popout,
                    );
                    return;
                }

                let _ = window
                    .app_handle()
                    .save_window_state(persisted_window_state_flags());
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .run(tauri::generate_context!())
        .expect("failed to run Trlka");
}

#[cfg(mobile)]
#[tauri::mobile_entry_point]
pub fn run() {
    tauri::Builder::default()
        .manage(signaling::NativeSignalingState::default())
        .invoke_handler(tauri::generate_handler![
            signaling::signaling_connect,
            signaling::signaling_receive,
            signaling::signaling_send,
            signaling::signaling_close,
            secure_session::secure_session_set,
            secure_session::secure_session_get,
            secure_session::secure_session_clear,
        ])
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(freetalk_secure_session::init())
        .run(tauri::generate_context!())
        .expect("failed to run Trlka on Android");
}
