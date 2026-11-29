// macOS account sockets remain live independently of a suspended WKWebView.
// Media-room signaling keeps its existing transport and reconnection contract.
use crate::signaling::{NativeCommand, NativeSignalEvent};
use futures_util::{SinkExt, StreamExt};
use std::time::Duration;
use tokio::{
    sync::mpsc,
    time::{sleep, timeout, Instant},
};
use tokio_tungstenite::{connect_async, tungstenite::Message};

fn close(events: &mpsc::UnboundedSender<NativeSignalEvent>, code: u16, reason: &str, by: &str) {
    let _ = events.send(NativeSignalEvent::Close {
        code,
        reason: reason.into(),
        initiated_by: by.into(),
    });
}

pub(crate) async fn run(
    url: &str,
    mut commands: mpsc::UnboundedReceiver<NativeCommand>,
    events: mpsc::UnboundedSender<NativeSignalEvent>,
    observe: impl Fn(&str),
    current: impl Fn() -> bool,
    disconnected: impl Fn(),
) {
    let mut authentication: Option<String> = None;
    let mut attempt = 0u32;
    let mut first = true;
    loop {
        if !current() {
            close(&events, 1000, "Account changed", "client");
            return;
        }
        let connected = tokio::select! {
            result = timeout(Duration::from_secs(10), connect_async(url)) => result,
            command = commands.recv() => match command {
                Some(NativeCommand::Close) | None => { return; },
                Some(NativeCommand::Reconnect) => { continue; },
                Some(NativeCommand::Send(_)) => { continue; },
            }
        };
        if let Ok(Ok((socket, response))) = connected {
            if !current() {
                close(&events, 1000, "Account changed", "client");
                return;
            }
            let (mut writer, mut reader) = socket.split();
            let mut authentication_failed = false;
            if first {
                first = false;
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
            } else if let Some(auth) = &authentication {
                if !matches!(
                    timeout(
                        Duration::from_secs(5),
                        writer.send(Message::Text(auth.clone().into()))
                    )
                    .await,
                    Ok(Ok(()))
                ) {
                    authentication_failed = true;
                }
            }
            let mut ready = false;
            let opened_at = Instant::now();
            let mut last_received = opened_at;
            let mut watchdog = tokio::time::interval(Duration::from_secs(5));
            while !authentication_failed {
                if !current() {
                    let _ = timeout(Duration::from_secs(1), writer.close()).await;
                    close(&events, 1000, "Account changed", "client");
                    return;
                }
                tokio::select! {
                    command = commands.recv() => match command {
                        Some(NativeCommand::Close) | None => { let _ = timeout(Duration::from_secs(1), writer.close()).await; return; },
                        Some(NativeCommand::Reconnect) => { let _ = timeout(Duration::from_secs(1), writer.close()).await; break; },
                        Some(NativeCommand::Send(value)) => {
                            if let Ok(value_json) = serde_json::from_str::<serde_json::Value>(&value) {
                                if value_json["type"] == "authenticate" {
                                    if ready { continue; }
                                    authentication = Some(value.clone());
                                }
                            }
                            if !matches!(timeout(Duration::from_secs(5),writer.send(Message::Text(value.into()))).await,Ok(Ok(()))) { break; }
                        },
                    },
                    incoming = reader.next() => match incoming {
                        Some(Ok(Message::Text(value))) if value.len() <= 1024 * 1024 => {
                            last_received = Instant::now();
                            if serde_json::from_str::<serde_json::Value>(&value).is_ok_and(|value| value["type"] == "ready") {
                                ready = true;
                                attempt = 0;
                            }
                            // Handle native ringing before queuing a single renderer event.
                            if current() { observe(&value); }
                            let _ = events.send(NativeSignalEvent::Message { data: value.to_string() });
                        },
                        Some(Ok(Message::Ping(value))) => {
                            last_received = Instant::now();
                            if !matches!(timeout(Duration::from_secs(5),writer.send(Message::Pong(value))).await,Ok(Ok(()))) { break; }
                        },
                        Some(Ok(Message::Pong(_))) => { last_received = Instant::now(); },
                        Some(Ok(Message::Close(frame))) => {
                            if let Some(frame) = frame {
                                let code = u16::from(frame.code);
                                if [4401,4403,1008].contains(&code) {
                                    disconnected();
                                    close(&events,code,&frame.reason,"server");
                                    return;
                                }
                            }
                            break;
                        },
                        Some(Ok(Message::Text(_))) | Some(Err(_)) | None => { break; },
                        Some(Ok(_)) => {},
                    },
                    _ = watchdog.tick() => {
                        // A missed server heartbeat or pre-auth stall must not leave a
                        // half-open socket indefinitely after a network/sleep transition.
                        if (!ready && opened_at.elapsed() >= Duration::from_secs(10))
                            || (ready && last_received.elapsed() >= Duration::from_secs(75)) { break; }
                    }
                }
            }
        }
        disconnected();
        if authentication.is_none() {
            close(&events, 1006, "Account connection unavailable", "transport");
            return;
        }
        if !current() {
            close(&events, 1000, "Account changed", "client");
            return;
        }
        if attempt >= 3 {
            // Hand a prolonged outage back to the existing JS endpoint pool and
            // token refresh path instead of retrying one dead host forever.
            close(
                &events,
                1006,
                "Account reconnect attempts exhausted",
                "transport",
            );
            return;
        }
        let delay = Duration::from_secs((1u64 << attempt.min(5)).min(30));
        attempt = attempt.saturating_add(1);
        tokio::select! {
            _ = sleep(delay) => {},
            command = commands.recv() => match command {
                Some(NativeCommand::Close) | None => { return; },
                Some(NativeCommand::Reconnect) => {},
                Some(NativeCommand::Send(value)) => {
                    if serde_json::from_str::<serde_json::Value>(&value).is_ok_and(|value| value["type"] == "authenticate") { authentication = Some(value); }
                },
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use tokio::net::TcpListener;
    use tokio_tungstenite::accept_async;

    #[tokio::test]
    async fn macos_background_account_receives_and_reconnects_without_renderer_polling() {
        timeout(Duration::from_secs(15), scenario())
            .await
            .expect("native account socket scenario stalled");
    }

    async fn scenario() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (send, receive) = mpsc::unbounded_channel();
        let (events, mut renderer) = mpsc::unbounded_channel();
        let observed = Arc::new(Mutex::new(Vec::new()));
        let messages = observed.clone();
        let worker = tokio::spawn(async move {
            run(
                &format!("ws://{address}/v1/chats/realtime"),
                receive,
                events,
                move |message| messages.lock().unwrap().push(message.to_owned()),
                || true,
                || {},
            )
            .await;
        });
        let (tcp, _) = listener.accept().await.unwrap();
        let mut socket = accept_async(tcp).await.unwrap();
        // Only the initial open is consumed. Incoming packets and reconnects
        // continue natively while the renderer queue remains deliberately unread.
        assert!(matches!(
            renderer.recv().await,
            Some(NativeSignalEvent::Open { .. })
        ));
        let authentication =
            r#"{"type":"authenticate","token":"fixture-not-a-real-account-token-12345"}"#;
        send.send(NativeCommand::Send(authentication.into()))
            .unwrap();
        assert!(matches!(socket.next().await, Some(Ok(Message::Text(_)))));
        socket
            .send(Message::Text(r#"{"type":"ready"}"#.into()))
            .await
            .unwrap();
        socket
            .send(Message::Text(
                r#"{"type":"incoming-call","invitationId":"first"}"#.into(),
            ))
            .await
            .unwrap();
        socket.send(Message::Ping(vec![1, 2].into())).await.unwrap();
        assert!(matches!(
            timeout(Duration::from_secs(3), socket.next())
                .await
                .unwrap(),
            Some(Ok(Message::Pong(_)))
        ));
        socket.close(None).await.unwrap();
        let (tcp, _) = timeout(Duration::from_secs(4), listener.accept())
            .await
            .unwrap()
            .unwrap();
        let mut again = accept_async(tcp).await.unwrap();
        assert!(
            matches!(again.next().await, Some(Ok(Message::Text(value))) if value.as_str() == authentication)
        );
        again
            .send(Message::Text(r#"{"type":"ready"}"#.into()))
            .await
            .unwrap();
        again
            .send(Message::Text(
                r#"{"type":"call-invitation-resolved","invitationId":"first"}"#.into(),
            ))
            .await
            .unwrap();
        again.send(Message::Ping(vec![3].into())).await.unwrap();
        assert!(matches!(again.next().await, Some(Ok(Message::Pong(_)))));
        assert_eq!(observed.lock().unwrap().len(), 4);
        send.send(NativeCommand::Close).unwrap();
        timeout(Duration::from_secs(3), worker)
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn macos_background_hands_repeated_failure_back_to_endpoint_failover() {
        timeout(Duration::from_secs(15), async {
            let listener=TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address=listener.local_addr().unwrap();
            let (send,receive)=mpsc::unbounded_channel();
            let (events,mut renderer)=mpsc::unbounded_channel();
            let worker=tokio::spawn(async move {
                run(&format!("ws://{address}/v1/chats/realtime"),receive,events,|_|{},||true,||{}).await;
            });
            let authentication=r#"{"type":"authenticate","token":"fixture-not-a-real-account-token-12345"}"#;
            for attempt in 0..4 {
                let (tcp,_)=listener.accept().await.unwrap();
                let mut server=accept_async(tcp).await.unwrap();
                if attempt==0 {
                    assert!(matches!(renderer.recv().await,Some(NativeSignalEvent::Open{..})));
                    send.send(NativeCommand::Send(authentication.into())).unwrap();
                }
                assert!(matches!(server.next().await,Some(Ok(Message::Text(value))) if value.as_str()==authentication));
                if attempt==0 { server.send(Message::Text(r#"{"type":"ready"}"#.into())).await.unwrap(); }
                server.close(None).await.unwrap();
            }
            worker.await.unwrap();
            let mut final_reason=None;
            while let Some(event)=renderer.recv().await {
                if let NativeSignalEvent::Close{code,reason,..}=event { final_reason=Some((code,reason)); }
            }
            assert_eq!(final_reason,Some((1006,"Account reconnect attempts exhausted".into())));
        }).await.expect("native retry failover scenario stalled");
    }

    #[tokio::test]
    async fn macos_background_heartbeats_cannot_extend_authentication_deadline() {
        timeout(Duration::from_secs(20), authentication_deadline_scenario())
            .await
            .expect("native authentication deadline scenario stalled");
    }

    async fn authentication_deadline_scenario() {
        use tokio_tungstenite::tungstenite::protocol::CloseFrame;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (send, receive) = mpsc::unbounded_channel();
        let (events, mut renderer) = mpsc::unbounded_channel();
        let worker = tokio::spawn(async move {
            run(
                &format!("ws://{address}/v1/chats/realtime"),
                receive,
                events,
                |_| {},
                || true,
                || {},
            )
            .await;
        });
        let (tcp, _) = listener.accept().await.unwrap();
        let mut server = accept_async(tcp).await.unwrap();
        assert!(matches!(
            renderer.recv().await,
            Some(NativeSignalEvent::Open { .. })
        ));
        let authentication =
            r#"{"type":"authenticate","token":"fixture-not-a-real-account-token-12345"}"#;
        send.send(NativeCommand::Send(authentication.into()))
            .unwrap();
        assert!(
            matches!(server.next().await,Some(Ok(Message::Text(value))) if value.as_str()==authentication)
        );
        let started = Instant::now();
        let (mut writer, mut reader) = server.split();
        let mut heartbeat = tokio::time::interval(Duration::from_millis(500));
        let mut pongs = 0;
        // A transport can remain responsive without ever authenticating. Its
        // heartbeats must not restart the account's absolute ready deadline.
        loop {
            tokio::select! {
                _ = heartbeat.tick() => {
                    if writer.send(Message::Ping(vec![1].into())).await.is_err() { break; }
                },
                message = reader.next() => match message {
                    Some(Ok(Message::Pong(_))) => pongs += 1,
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    _ => {},
                },
            }
        }
        assert!(pongs >= 10, "heartbeat traffic was not exercised");
        assert!(started.elapsed() >= Duration::from_secs(9));
        assert!(started.elapsed() < Duration::from_secs(13));
        drop(writer);
        drop(reader);
        let (tcp, _) = listener.accept().await.unwrap();
        let mut server = accept_async(tcp).await.unwrap();
        assert!(
            matches!(server.next().await,Some(Ok(Message::Text(value))) if value.as_str()==authentication)
        );
        server
            .close(Some(CloseFrame {
                code: 4401.into(),
                reason: "Unauthorized".into(),
            }))
            .await
            .unwrap();
        worker.await.unwrap();
        assert!(matches!(
            renderer.recv().await,
            Some(NativeSignalEvent::Close { code: 4401, .. })
        ));
    }
}
