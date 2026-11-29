use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use std::{
    collections::HashMap,
    sync::atomic::{AtomicU64, Ordering},
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, State};
use tokio::sync::{mpsc, Mutex};
use tokio_tungstenite::{connect_async, tungstenite::Message};
use url::Url;

const MAX_SIGNAL_BYTES: usize = 32 * 1024;
const MAX_ACCOUNT_EVENT_BYTES: usize = 1024 * 1024;
const PRODUCTION_SIGNALING_HOST: &str = "freetalk.191-44-38-60.sslip.io";
const MOSCOW_SIGNALING_HOST: &str = "freetalk.185-225-201-129.sslip.io";

#[derive(Default)]
pub struct NativeSignalingState {
    connections: Mutex<HashMap<String, ConnectionControl>>,
    next_generation: AtomicU64,
}

struct ConnectionControl {
    generation: u64,
    commands: mpsc::UnboundedSender<NativeCommand>,
    events: Arc<Mutex<mpsc::UnboundedReceiver<NativeSignalEvent>>>,
    #[cfg(target_os = "macos")]
    account: bool,
}

pub(crate) enum NativeCommand {
    Send(String),
    Close,
    #[cfg(target_os = "macos")]
    Reconnect,
}

#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum NativeSignalEvent {
    Open {
        #[serde(rename = "serverConnectionId")]
        server_connection_id: Option<String>,
        #[serde(rename = "edgeColo")]
        edge_colo: Option<String>,
        #[serde(rename = "cfRay")]
        cf_ray: Option<String>,
    },
    Message {
        data: String,
    },
    Sent {
        #[serde(rename = "messageType")]
        message_type: String,
        timestamp: Option<u64>,
        #[serde(rename = "nativeSentAt")]
        native_sent_at: u64,
    },
    Close {
        code: u16,
        reason: String,
        #[serde(rename = "initiatedBy")]
        initiated_by: String,
    },
    Error {
        message: String,
    },
}

fn message_metadata(message: &str) -> Option<(String, Option<u64>)> {
    let value = serde_json::from_str::<serde_json::Value>(message).ok()?;
    Some((
        value.get("type")?.as_str()?.to_owned(),
        value
            .get("timestamp")
            .and_then(|timestamp| timestamp.as_u64()),
    ))
}

fn unix_time_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn validate_url(raw: &str) -> Result<(), String> {
    let url = Url::parse(raw).map_err(|_| "Некорректный адрес сигналинга".to_string())?;
    let host = url
        .host_str()
        .ok_or_else(|| "В адресе сигналинга отсутствует хост".to_string())?;
    let production = url.scheme() == "wss"
        && matches!(host, PRODUCTION_SIGNALING_HOST | MOSCOW_SIGNALING_HOST)
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(url.port(), None | Some(443));
    let local = url.scheme() == "ws" && matches!(host, "127.0.0.1" | "localhost" | "::1");
    if !production && !local {
        return Err("Нативный сигналинг разрешён только для сервера Trlka".to_string());
    }
    let account_path = if production {
        "/api/v1/chats/realtime"
    } else {
        "/v1/chats/realtime"
    };
    if url.path() != "/ws" && url.path() != account_path {
        return Err("Некорректный путь сигналинга".to_string());
    }
    Ok(())
}

fn validate_message(message: &str) -> Result<(), String> {
    if message.len() > MAX_SIGNAL_BYTES {
        return Err("Сигнальное сообщение превышает 32 КБ".to_string());
    }
    serde_json::from_str::<serde_json::Value>(message)
        .map(|_| ())
        .map_err(|_| "Сигнальное сообщение не является JSON".to_string())
}

fn debug_message(direction: &str, message: &str) {
    if std::env::var_os("FREETALK_SIGNAL_DEBUG").is_none() {
        return;
    }
    let kind = serde_json::from_str::<serde_json::Value>(message)
        .ok()
        .and_then(|value| value.get("type")?.as_str().map(ToOwned::to_owned))
        .unwrap_or_else(|| "unknown".into());
    eprintln!("Trlka signaling {direction}: {kind}");
}

#[tauri::command]
pub async fn signaling_connect(
    app: AppHandle,
    state: State<'_, NativeSignalingState>,
    connection_id: String,
    url: String,
    account_user_id: Option<String>,
) -> Result<(), String> {
    validate_url(&url)?;
    if connection_id.is_empty()
        || connection_id.len() > 64
        || !connection_id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '-')
    {
        return Err("Некорректный идентификатор соединения".to_string());
    }

    let generation = state.next_generation.fetch_add(1, Ordering::Relaxed);
    #[cfg(not(target_os = "macos"))]
    let _ = account_user_id;
    #[cfg(target_os = "macos")]
    let account = Url::parse(&url).is_ok_and(|url| url.path() != "/ws");
    #[cfg(target_os = "macos")]
    if account {
        if let Some(owner) = account_user_id.as_deref() {
            crate::macos_call_notifications::register_connection(&connection_id, generation, owner);
        }
    }
    let (commands, receiver) = mpsc::unbounded_channel();
    let (events, event_receiver) = mpsc::unbounded_channel();
    if let Some(previous) = state.connections.lock().await.insert(
        connection_id.clone(),
        ConnectionControl {
            generation,
            commands,
            events: Arc::new(Mutex::new(event_receiver)),
            #[cfg(target_os = "macos")]
            account,
        },
    ) {
        let _ = previous.commands.send(NativeCommand::Close);
    }

    // The socket task owns network I/O. Incoming events are retained in a
    // per-connection queue until the frontend explicitly receives them, so
    // late room/SDP/ICE messages cannot be lost between IPC event callbacks.
    tauri::async_runtime::spawn(run_connection(
        app,
        connection_id,
        generation,
        url,
        receiver,
        events,
    ));
    Ok(())
}

#[tauri::command]
pub async fn signaling_receive(
    state: State<'_, NativeSignalingState>,
    connection_id: String,
) -> Result<NativeSignalEvent, String> {
    receive_next(&state, &connection_id).await
}

async fn receive_next(
    state: &NativeSignalingState,
    connection_id: &str,
) -> Result<NativeSignalEvent, String> {
    let (events, _generation) = {
        let connections = state.connections.lock().await;
        connections
            .get(connection_id)
            .map(|connection| (Arc::clone(&connection.events), connection.generation))
            .ok_or_else(|| "Нативный сигналинг не подключён".to_string())?
    };

    let event = events
        .lock()
        .await
        .recv()
        .await
        .ok_or_else(|| "Нативный сигналинг уже закрыт".to_string())?;
    #[cfg(target_os = "macos")]
    if matches!(event, NativeSignalEvent::Close { .. }) {
        let mut connections = state.connections.lock().await;
        if connections
            .get(connection_id)
            .is_some_and(|connection| connection.account && connection.generation == _generation)
        {
            connections.remove(connection_id);
        }
    }
    Ok(event)
}

#[tauri::command]
pub async fn signaling_send(
    state: State<'_, NativeSignalingState>,
    connection_id: String,
    message: String,
) -> Result<(), String> {
    validate_message(&message)?;
    let connections = state.connections.lock().await;
    let connection = connections
        .get(&connection_id)
        .ok_or_else(|| "Нативный сигналинг не подключён".to_string())?;
    connection
        .commands
        .send(NativeCommand::Send(message))
        .map_err(|_| "Нативный сигналинг уже закрыт".to_string())
}

#[tauri::command]
pub async fn signaling_close(
    state: State<'_, NativeSignalingState>,
    connection_id: String,
) -> Result<(), String> {
    if let Some(connection) = state.connections.lock().await.remove(&connection_id) {
        #[cfg(target_os = "macos")]
        if connection.account {
            crate::macos_call_notifications::unregister_connection(
                &connection_id,
                connection.generation,
            );
        }
        let _ = connection.commands.send(NativeCommand::Close);
    }
    Ok(())
}

async fn run_connection(
    app: AppHandle,
    connection_id: String,
    generation: u64,
    url: String,
    mut commands: mpsc::UnboundedReceiver<NativeCommand>,
    events: mpsc::UnboundedSender<NativeSignalEvent>,
) {
    #[cfg(target_os = "macos")]
    if Url::parse(&url).is_ok_and(|url| url.path() != "/ws") {
        let notify_id = connection_id.clone();
        let current_id = connection_id.clone();
        let down_id = connection_id.clone();
        crate::account_socket::run(
            &url,
            commands,
            events.clone(),
            move |data| crate::macos_call_notifications::observe(&notify_id, generation, data),
            move || crate::macos_call_notifications::connection_current(&current_id, generation),
            move || crate::macos_call_notifications::transport_down(&down_id, generation),
        )
        .await;
        crate::macos_call_notifications::unregister_connection(&connection_id, generation);
        // Preserve queued packets and the terminal reason until the renderer
        // drains Close. Removing here loses 4401/Session ended behind old frames.
        return;
    }
    let max_event_bytes = if Url::parse(&url).is_ok_and(|url| url.path() == "/ws") {
        MAX_SIGNAL_BYTES
    } else {
        MAX_ACCOUNT_EVENT_BYTES
    };
    match connect_async(&url).await {
        Ok((socket, response)) => {
            let header = |name: &str| {
                response
                    .headers()
                    .get(name)
                    .and_then(|value| value.to_str().ok())
                    .map(ToOwned::to_owned)
            };
            let _ = events.send(NativeSignalEvent::Open {
                server_connection_id: header("x-freetalk-server-connection-id"),
                edge_colo: header("x-freetalk-edge-colo"),
                cf_ray: header("cf-ray"),
            });
            let (mut writer, mut reader) = socket.split();
            loop {
                tokio::select! {
                    command = commands.recv() => match command {
                        Some(NativeCommand::Send(value)) => {
                            debug_message("out", &value);
                            let metadata = message_metadata(&value);
                            if writer.send(Message::Text(value.into())).await.is_err() {
                                let _ = events.send(NativeSignalEvent::Error {
                                    message: "Не удалось отправить сообщение через нативный сигналинг".into(),
                                });
                                break;
                            }
                            if let Some((message_type, timestamp)) = metadata
                                .filter(|(message_type, _)| message_type != "ice-candidate")
                            {
                                let _ = events.send(NativeSignalEvent::Sent {
                                    message_type,
                                    timestamp,
                                    native_sent_at: unix_time_ms(),
                                });
                            }
                        }
                        Some(NativeCommand::Close) | None => {
                            let _ = writer.close().await;
                            break;
                        }
                        #[cfg(target_os = "macos")]
                        Some(NativeCommand::Reconnect) => { break; }
                    },
                    incoming = reader.next() => match incoming {
                        Some(Ok(Message::Text(value))) if value.len() <= max_event_bytes => {
                            debug_message("in", &value);
                            let _ = events.send(NativeSignalEvent::Message { data: value.to_string() });
                        }
                        Some(Ok(Message::Close(frame))) => {
                            let (code, reason) = frame
                                .map(|item| (u16::from(item.code), item.reason.to_string()))
                                .unwrap_or((1005, String::new()));
                            let _ = events.send(NativeSignalEvent::Close {
                                code,
                                reason,
                                initiated_by: "server".into(),
                            });
                            break;
                        }
                        Some(Ok(Message::Ping(value))) => {
                            if writer.send(Message::Pong(value)).await.is_err() { break; }
                        }
                        Some(Ok(_)) => {}
                        Some(Err(error)) => {
                            let _ = events.send(NativeSignalEvent::Error { message: error.to_string() });
                            break;
                        }
                        None => {
                            let _ = events.send(NativeSignalEvent::Close {
                                code: 1006,
                                reason: "Поток WebSocket завершился без close frame".into(),
                                initiated_by: "transport".into(),
                            });
                            break;
                        },
                    }
                }
            }
        }
        Err(error) => {
            let _ = events.send(NativeSignalEvent::Error {
                message: format!("Нативное WSS-соединение не установлено: {error}"),
            });
        }
    }

    let state = app.state::<NativeSignalingState>();
    let mut connections = state.connections.lock().await;
    if connections
        .get(&connection_id)
        .is_some_and(|connection| connection.generation == generation)
    {
        connections.remove(&connection_id);
        let _ = events.send(NativeSignalEvent::Close {
            code: 1006,
            reason: "Задача нативного WebSocket завершена".into(),
            initiated_by: "transport".into(),
        });
    }
}

#[cfg(target_os = "macos")]
pub fn resume_account_connections(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let state = app.state::<NativeSignalingState>();
        for connection in state.connections.lock().await.values() {
            if connection.account {
                let _ = connection.commands.send(NativeCommand::Reconnect);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{message_metadata, validate_message, validate_url, NativeSignalEvent};

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn macos_background_keeps_terminal_reason_behind_unread_events() {
        use super::{receive_next, ConnectionControl, NativeSignalingState};
        use std::sync::Arc;
        use tokio::sync::{mpsc, Mutex};
        let state = NativeSignalingState::default();
        let (commands, _) = mpsc::unbounded_channel();
        let (events, receiver) = mpsc::unbounded_channel();
        state.connections.lock().await.insert(
            "account".into(),
            ConnectionControl {
                generation: 7,
                commands,
                events: Arc::new(Mutex::new(receiver)),
                account: true,
            },
        );
        events
            .send(NativeSignalEvent::Message {
                data: r#"{"type":"ready"}"#.into(),
            })
            .unwrap();
        events
            .send(NativeSignalEvent::Close {
                code: 4401,
                reason: "Session ended".into(),
                initiated_by: "server".into(),
            })
            .unwrap();
        drop(events);
        assert!(matches!(
            receive_next(&state, "account").await,
            Ok(NativeSignalEvent::Message { .. })
        ));
        assert!(state.connections.lock().await.contains_key("account"));
        assert!(
            matches!(receive_next(&state,"account").await,Ok(NativeSignalEvent::Close{code:4401,reason,..}) if reason=="Session ended")
        );
        assert!(!state.connections.lock().await.contains_key("account"));
    }

    #[test]
    fn only_allows_freetalk_or_local_signaling() {
        assert!(validate_url("wss://freetalk.191-44-38-60.sslip.io/ws?room=ABCDEFGH2345").is_ok());
        assert!(
            validate_url("wss://freetalk.185-225-201-129.sslip.io/ws?room=ABCDEFGH2345").is_ok()
        );
        assert!(
            validate_url("wss://freetalk.185-225-201-129.sslip.io/api/v1/chats/realtime").is_ok()
        );
        assert!(validate_url("wss://freetalk.185-225-201-129.sslip.io.attacker.test/ws").is_err());
        assert!(validate_url("wss://user@freetalk.185-225-201-129.sslip.io/ws").is_err());
        assert!(validate_url("wss://freetalk.185-225-201-129.sslip.io:444/ws").is_err());
        assert!(validate_url("ws://127.0.0.1:8787/ws?room=ABCDEFGH2345").is_ok());
        assert!(validate_url("wss://example.com/ws").is_err());
        assert!(validate_url("https://freetalk.191-44-38-60.sslip.io/ws").is_err());
        assert!(validate_url("wss://freetalk.191-44-38-60.sslip.io/api/v1/chats/realtime").is_ok());
        assert!(validate_url("ws://127.0.0.1:8790/v1/chats/realtime").is_ok());
        assert!(validate_url("wss://example.com/api/v1/chats/realtime").is_err());
        assert!(validate_url("wss://freetalk.191-44-38-60.sslip.io/api/v1/auth/login").is_err());
    }

    #[test]
    fn limits_and_validates_outbound_messages() {
        assert!(validate_message(r#"{"type":"ping","timestamp":1}"#).is_ok());
        assert!(validate_message("not json").is_err());
        assert!(validate_message(&format!(r#"{{"value":"{}"}}"#, "x".repeat(33_000))).is_err());
    }

    #[test]
    fn extracts_message_metadata_for_native_send_confirmation() {
        assert_eq!(
            message_metadata(r#"{"type":"ping","timestamp":1787565956}"#),
            Some(("ping".into(), Some(1787565956)))
        );
        assert_eq!(
            message_metadata(r#"{"type":"leave-room"}"#),
            Some(("leave-room".into(), None))
        );
        assert_eq!(message_metadata("not-json"), None);
    }

    #[test]
    fn serializes_native_diagnostic_fields_for_typescript() {
        let opened = serde_json::to_value(NativeSignalEvent::Open {
            server_connection_id: Some("server-connection".into()),
            edge_colo: Some("SVO".into()),
            cf_ray: Some("ray-SVO".into()),
        })
        .unwrap();
        assert_eq!(opened["serverConnectionId"], "server-connection");
        assert_eq!(opened["edgeColo"], "SVO");
        assert_eq!(opened["cfRay"], "ray-SVO");

        let sent = serde_json::to_value(NativeSignalEvent::Sent {
            message_type: "ping".into(),
            timestamp: Some(123),
            native_sent_at: 456,
        })
        .unwrap();
        assert_eq!(sent["kind"], "sent");
        assert_eq!(sent["messageType"], "ping");
        assert_eq!(sent["timestamp"], 123);
        assert_eq!(sent["nativeSentAt"], 456);

        let closed = serde_json::to_value(NativeSignalEvent::Close {
            code: 1006,
            reason: "reset".into(),
            initiated_by: "transport".into(),
        })
        .unwrap();
        assert_eq!(closed["initiatedBy"], "transport");
    }
}
