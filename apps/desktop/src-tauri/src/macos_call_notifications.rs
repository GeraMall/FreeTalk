use serde::Serialize;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationStatus {
    supported: bool,
    managed: bool,
    authorization: String,
}

#[tauri::command]
pub fn macos_call_notifications_configure(
    webview: tauri::Webview,
    user_id: Option<String>,
    sound_enabled: bool,
    volume: f64,
) -> Result<NotificationStatus, String> {
    if webview.label() != "main" {
        return Err("Main app context is required".into());
    }
    #[cfg(target_os = "macos")]
    return platform::configure(user_id, sound_enabled, volume);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (user_id, sound_enabled, volume);
        Ok(unsupported())
    }
}

#[tauri::command]
pub async fn macos_call_notifications_permission(
    webview: tauri::Webview,
    request: bool,
) -> Result<NotificationStatus, String> {
    if webview.label() != "main" {
        return Err("Main app context is required".into());
    }
    #[cfg(target_os = "macos")]
    return platform::permission(request).await;
    #[cfg(not(target_os = "macos"))]
    {
        let _ = request;
        Ok(unsupported())
    }
}

#[tauri::command]
pub fn macos_call_notifications_resolve(
    webview: tauri::Webview,
    invitation_id: String,
) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("Main app context is required".into());
    }
    #[cfg(target_os = "macos")]
    platform::resolve(&invitation_id);
    #[cfg(not(target_os = "macos"))]
    let _ = invitation_id;
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn unsupported() -> NotificationStatus {
    NotificationStatus {
        supported: false,
        managed: false,
        authorization: "unknown".into(),
    }
}

#[cfg(target_os = "macos")]
pub use platform::{
    connection_current, initialize, observe, register_connection, transport_down,
    unregister_connection,
};

#[cfg(target_os = "macos")]
mod platform {
    use super::NotificationStatus;
    use serde_json::{json, Value};
    use std::{
        collections::HashMap,
        ffi::{c_char, CStr, CString},
        sync::{Mutex, OnceLock},
        time::{Duration, SystemTime, UNIX_EPOCH},
    };
    use tauri::{AppHandle, Emitter};
    use tokio::sync::oneshot;

    extern "C" {
        fn trlka_calls_initialize(
            callback: extern "C" fn(*const c_char),
            audio: *const u8,
            audio_count: isize,
        );
        fn trlka_calls_command(json: *const c_char);
    }

    struct Connection {
        owner: String,
        ready: bool,
    }
    struct Pending {
        id: String,
        expires_at: u64,
        epoch: u64,
    }
    struct State {
        user_id: Option<String>,
        epoch: u64,
        authorization: String,
        connections: HashMap<(String, u64), Connection>,
        pending: Option<Pending>,
        terminal: HashMap<String, u64>,
        permission_id: u64,
        permission_waiters: HashMap<u64, oneshot::Sender<()>>,
    }
    struct Service {
        app: AppHandle,
        state: Mutex<State>,
    }
    static SERVICE: OnceLock<Service> = OnceLock::new();

    fn now_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64
    }
    fn uuid(value: &str) -> bool {
        value.len() == 36
            && value.bytes().enumerate().all(|(i, c)| {
                if [8, 13, 18, 23].contains(&i) {
                    c == b'-'
                } else {
                    c.is_ascii_hexdigit()
                }
            })
    }
    fn command(value: Value) {
        if let Ok(value) = CString::new(value.to_string()) {
            unsafe { trlka_calls_command(value.as_ptr()) };
        }
    }
    fn status(state: &State) -> NotificationStatus {
        NotificationStatus {
            supported: true,
            managed: state.user_id.is_some(),
            authorization: state.authorization.clone(),
        }
    }
    fn has_ready(state: &State) -> bool {
        state
            .connections
            .values()
            .any(|connection| connection.ready && Some(&connection.owner) == state.user_id.as_ref())
    }
    fn remember_terminal(state: &mut State, id: &str) {
        let now = now_ms();
        state.terminal.retain(|_, expiry| *expiry > now);
        if state.terminal.len() >= 256 {
            if let Some(oldest) = state
                .terminal
                .iter()
                .min_by_key(|(_, expiry)| **expiry)
                .map(|(id, _)| id.clone())
            {
                state.terminal.remove(&oldest);
            }
        }
        state.terminal.insert(id.into(), now.saturating_add(60_000));
    }
    fn transport(state: &State) {
        if let Some(value) = transport_value(state) {
            command(value);
        }
    }
    fn transport_value(state: &State) -> Option<Value> {
        if let Some(owner) = &state.user_id {
            return Some(
                json!({"kind":"transport","userId":owner,"scope":state.epoch.to_string(),"connected":has_ready(state)}),
            );
        }
        None
    }

    pub fn initialize(app: &AppHandle) {
        if SERVICE
            .set(Service {
                app: app.clone(),
                state: Mutex::new(State {
                    user_id: None,
                    epoch: 0,
                    authorization: "unknown".into(),
                    connections: HashMap::new(),
                    terminal: HashMap::new(),
                    pending: None,
                    permission_id: 0,
                    permission_waiters: HashMap::new(),
                }),
            })
            .is_err()
        {
            return;
        }
        let audio = include_bytes!("../../public/sounds/incoming-call.wav");
        unsafe { trlka_calls_initialize(callback, audio.as_ptr(), audio.len() as isize) };
    }

    pub fn configure(
        user_id: Option<String>,
        sound: bool,
        volume: f64,
    ) -> Result<NotificationStatus, String> {
        if user_id.as_ref().is_some_and(|id| !uuid(id)) {
            return Err("Invalid account identifier".into());
        }
        let service = SERVICE
            .get()
            .ok_or("Native call notifications are unavailable")?;
        let mut state = service
            .state
            .lock()
            .map_err(|_| "Native call state unavailable")?;
        if state.user_id != user_id {
            state.epoch = state.epoch.wrapping_add(1);
            state.pending = None;
            state.terminal.clear();
            state
                .connections
                .retain(|_, connection| Some(&connection.owner) == user_id.as_ref());
            state.user_id = user_id;
        }
        command(
            json!({"kind":"configure","userId":state.user_id,"soundEnabled":sound,"volume":if volume.is_finite() {volume.clamp(0.0,1.0)} else {0.0}}),
        );
        transport(&state);
        Ok(status(&state))
    }

    pub async fn permission(request: bool) -> Result<NotificationStatus, String> {
        let service = SERVICE
            .get()
            .ok_or("Native call notifications are unavailable")?;
        let (id, receive) = {
            let mut state = service
                .state
                .lock()
                .map_err(|_| "Native call state unavailable")?;
            state.permission_id = state.permission_id.wrapping_add(1);
            let id = state.permission_id;
            let (send, receive) = oneshot::channel();
            state.permission_waiters.insert(id, send);
            command(json!({"kind":"permission","requestId":id,"request":request}));
            (id, receive)
        };
        // A person may leave a consent dialog open; it must not block the account.
        let _ =
            tokio::time::timeout(Duration::from_secs(if request { 30 } else { 3 }), receive).await;
        let mut state = service
            .state
            .lock()
            .map_err(|_| "Native call state unavailable")?;
        state.permission_waiters.remove(&id);
        Ok(status(&state))
    }

    pub fn resolve(id: &str) {
        if !uuid(id) {
            return;
        }
        if let Some(service) = SERVICE.get() {
            if let Ok(mut state) = service.state.lock() {
                remember_terminal(&mut state, id);
                if state
                    .pending
                    .as_ref()
                    .is_some_and(|pending| pending.id == id)
                {
                    state.pending = None;
                }
                command(json!({"kind":"resolve","invitationId":id}));
            }
        }
    }

    pub fn register_connection(id: &str, generation: u64, owner: &str) {
        if !uuid(owner) {
            return;
        }
        if let Some(service) = SERVICE.get() {
            if let Ok(mut state) = service.state.lock() {
                state.connections.retain(|(old_id, _), _| old_id != id);
                state.connections.insert(
                    (id.to_owned(), generation),
                    Connection {
                        owner: owner.into(),
                        ready: false,
                    },
                );
            }
        }
    }
    pub fn connection_current(id: &str, generation: u64) -> bool {
        SERVICE
            .get()
            .and_then(|service| service.state.lock().ok())
            .is_some_and(|state| {
                state
                    .connections
                    .get(&(id.into(), generation))
                    .is_some_and(|connection| {
                        state
                            .user_id
                            .as_ref()
                            .map_or(true, |owner| owner == &connection.owner)
                    })
            })
    }
    pub fn transport_down(id: &str, generation: u64) {
        if let Some(service) = SERVICE.get() {
            if let Ok(mut state) = service.state.lock() {
                if let Some(connection) = state.connections.get_mut(&(id.into(), generation)) {
                    connection.ready = false;
                }
                if !has_ready(&state) {
                    state.pending = None;
                    transport(&state);
                }
            }
        }
    }
    pub fn unregister_connection(id: &str, generation: u64) {
        transport_down(id, generation);
        if let Some(service) = SERVICE.get() {
            if let Ok(mut state) = service.state.lock() {
                state.connections.remove(&(id.into(), generation));
            }
        }
    }

    pub fn observe(id: &str, generation: u64, data: &str) {
        let Ok(value) = serde_json::from_str::<Value>(data) else {
            return;
        };
        let Some(service) = SERVICE.get() else {
            return;
        };
        let Ok(mut state) = service.state.lock() else {
            return;
        };
        let key = (id.to_owned(), generation);
        process_message(&mut state, &key, &value, command);
    }

    fn process_message(
        state: &mut State,
        key: &(String, u64),
        value: &Value,
        mut emit: impl FnMut(Value),
    ) {
        let Some(connection) = state.connections.get(key) else {
            return;
        };
        if value["type"] == "ready" {
            if let Some(connection) = state.connections.get_mut(key) {
                connection.ready = true;
            }
            if let Some(value) = transport_value(state) {
                emit(value);
            }
            return;
        }
        if !connection.ready || Some(&connection.owner) != state.user_id.as_ref() {
            return;
        }
        if value["type"] == "call-invitation-resolved" {
            if let Some(invitation) = value["invitationId"].as_str() {
                if !uuid(invitation) {
                    return;
                }
                remember_terminal(state, invitation);
                if state
                    .pending
                    .as_ref()
                    .is_some_and(|pending| pending.id == invitation)
                {
                    state.pending = None;
                    emit(json!({"kind":"resolve","invitationId":invitation}));
                }
            }
        } else if value["type"] == "incoming-call" {
            let Some((invitation, name, expires_at)) = parse_incoming(&value, now_ms()) else {
                return;
            };
            if state
                .terminal
                .get(&invitation)
                .is_some_and(|expires| *expires > now_ms())
            {
                return;
            }
            if state
                .pending
                .as_ref()
                .is_some_and(|pending| pending.id == invitation && pending.epoch == state.epoch)
            {
                return;
            }
            state.pending = Some(Pending {
                id: invitation.clone(),
                expires_at,
                epoch: state.epoch,
            });
            emit(
                json!({"kind":"incoming","userId":state.user_id,"scope":state.epoch.to_string(),
                "invitationId":invitation,"displayName":name,"expiresAtMs":expires_at}),
            );
        }
    }

    fn parse_incoming(value: &Value, now: u64) -> Option<(String, String, u64)> {
        let id = value["invitationId"].as_str()?;
        let name = value["inviter"]["displayName"].as_str()?;
        let timestamp = chrono::DateTime::parse_from_rfc3339(value["expiresAt"].as_str()?)
            .ok()?
            .timestamp_millis();
        if !uuid(id) || name.trim().is_empty() || name.chars().count() > 48 || timestamp < 0 {
            return None;
        }
        let expires = timestamp as u64;
        if expires <= now || expires > now.saturating_add(45_000) {
            return None;
        }
        Some((id.into(), name.into(), expires))
    }

    extern "C" fn callback(raw: *const c_char) {
        if raw.is_null() {
            return;
        }
        let Ok(text) = (unsafe { CStr::from_ptr(raw) }).to_str() else {
            return;
        };
        let Ok(value) = serde_json::from_str::<Value>(text) else {
            return;
        };
        let Some(service) = SERVICE.get() else {
            return;
        };
        let Ok(mut state) = service.state.lock() else {
            return;
        };
        match value["kind"].as_str() {
            Some("permission") => {
                if let Some(authorization) = value["authorization"].as_str() {
                    state.authorization = authorization.into();
                }
                if let Some(id) = value["requestId"].as_u64() {
                    if let Some(send) = state.permission_waiters.remove(&id) {
                        let _ = send.send(());
                    }
                }
            }
            Some("action") => {
                let Some(id) = value["invitationId"].as_str() else {
                    return;
                };
                let Some(action) = value["action"]
                    .as_str()
                    .filter(|action| ["accept", "decline", "open"].contains(action))
                else {
                    return;
                };
                if !state.pending.as_ref().is_some_and(|pending| {
                    pending.id == id
                        && pending.epoch == state.epoch
                        && pending.expires_at > now_ms()
                }) {
                    return;
                }
                state.pending = None;
                remember_terminal(&mut state, id);
                let _ = service.app.emit(
                    "macos-incoming-call-action",
                    json!({"invitationId":id,"action":action}),
                );
                if action != "decline" {
                    let app = service.app.clone();
                    let _ = service
                        .app
                        .run_on_main_thread(move || crate::show_main_window(&app));
                }
            }
            Some("expired") => {
                if let Some(id) = value["invitationId"].as_str() {
                    remember_terminal(&mut state, id);
                    if state
                        .pending
                        .as_ref()
                        .is_some_and(|pending| pending.id == id)
                    {
                        state.pending = None;
                    }
                }
            }
            Some("resume") => {
                let reason = value["reason"].as_str().unwrap_or("activated");
                if reason != "activated" {
                    state.pending = None;
                }
                let _ = service
                    .app
                    .emit("macos-call-notifications-resume", json!({"reason":reason}));
                if reason != "activated" {
                    crate::signaling::resume_account_connections(service.app.clone());
                }
            }
            _ => {}
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        #[test]
        fn macos_background_rejects_stale_malformed_and_unbounded_invites() {
            let now = 1_795_968_000_000;
            let mut value = json!({"invitationId":"11111111-1111-4111-8111-111111111111","inviter":{"displayName":"Герман"},"expiresAt":"2026-11-29T16:00:30.000Z"});
            assert!(parse_incoming(&value, now).is_some());
            assert!(parse_incoming(&value, now + 31_000).is_none());
            assert!(parse_incoming(&value, now - 20_000).is_none());
            value["invitationId"] = json!("not-a-call");
            assert!(parse_incoming(&value, now).is_none());
        }

        #[test]
        fn macos_background_deduplicates_accounts_and_cannot_resurrect_resolved_calls() {
            let owner = "11111111-1111-4111-8111-111111111111".to_owned();
            let first = ("first".to_owned(), 1);
            let second = ("second".to_owned(), 2);
            let mut state = State {
                user_id: Some(owner.clone()),
                epoch: 1,
                authorization: "unknown".into(),
                connections: HashMap::from([
                    (
                        first.clone(),
                        Connection {
                            owner: owner.clone(),
                            ready: true,
                        },
                    ),
                    (second.clone(), Connection { owner, ready: true }),
                ]),
                pending: None,
                terminal: HashMap::new(),
                permission_id: 0,
                permission_waiters: HashMap::new(),
            };
            let id = "22222222-2222-4222-8222-222222222222";
            let incoming = json!({"type":"incoming-call","invitationId":id,"inviter":{"displayName":"Caller"},
                "expiresAt":chrono::DateTime::from_timestamp_millis((now_ms()+30_000) as i64).unwrap().to_rfc3339()});
            let mut commands = Vec::new();
            process_message(&mut state, &first, &incoming, |value| commands.push(value));
            process_message(&mut state, &second, &incoming, |value| commands.push(value));
            assert_eq!(commands.len(), 1);
            state.connections.get_mut(&first).unwrap().ready = false;
            assert!(has_ready(&state));
            process_message(
                &mut state,
                &second,
                &json!({"type":"call-invitation-resolved","invitationId":id}),
                |value| commands.push(value),
            );
            process_message(&mut state, &second, &incoming, |value| commands.push(value));
            assert_eq!(commands.len(), 2);
            assert_eq!(commands[1]["kind"], "resolve");
            assert!(state.pending.is_none());
            state.connections.clear();
            process_message(&mut state, &first, &incoming, |value| commands.push(value));
            assert_eq!(commands.len(), 2);
        }
    }
}
