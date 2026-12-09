use super::*;
use std::sync::atomic::{AtomicU64, Ordering};

const START: u64 = 1_800_000_000_000;
fn token(prefix: char, index: usize) -> String {
    format!("{}{}", prefix.to_string().repeat(63), index)
}
fn iso(ms: u64) -> String {
    chrono::DateTime::from_timestamp_millis(ms as i64)
        .unwrap()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
fn tokens(index: usize) -> SessionTokens {
    SessionTokens {
        access_token: token('a', index),
        refresh_token: token('r', index),
        access_expires_at: iso(START + 900_000),
        refresh_expires_at: iso(START + 30 * 86_400_000),
    }
}
fn json_reply(status: u16, value: Value) -> HttpReply {
    HttpReply {
        status,
        body: serde_json::to_vec(&value).unwrap(),
    }
}
fn session_body(session: &SessionTokens) -> Value {
    json!({"session":{"accessToken":session.access_token,"refreshToken":session.refresh_token,"accessExpiresAt":session.access_expires_at,"refreshExpiresAt":session.refresh_expires_at,"refreshRecovery":{"version":1,"replayUntil":iso(START+600_000)}}})
}

#[derive(Default)]
struct Store {
    refresh: Option<String>,
    pending: Option<PendingRefresh>,
    fail_read: bool,
    fail_write: bool,
    fail_pending_write: bool,
    fail_clear: bool,
    clear_count: usize,
}
struct MemoryVault(Mutex<Store>);
impl MemoryVault {
    fn new() -> Self {
        Self(Mutex::new(Store {
            refresh: Some(token('r', 0)),
            ..Store::default()
        }))
    }
}
impl Vault for MemoryVault {
    fn read_refresh(&self) -> Result<Option<String>, ()> {
        let state = self.0.lock().unwrap();
        if state.fail_read {
            Err(())
        } else {
            Ok(state.refresh.clone())
        }
    }
    fn write_refresh(&self, value: &str) -> Result<(), ()> {
        let mut state = self.0.lock().unwrap();
        if state.fail_write {
            return Err(());
        }
        state.refresh = Some(value.to_owned());
        Ok(())
    }
    fn clear_refresh(&self) -> Result<(), ()> {
        let mut state = self.0.lock().unwrap();
        if state.fail_clear {
            return Err(());
        }
        state.refresh = None;
        state.clear_count += 1;
        Ok(())
    }
    fn read_pending(&self) -> Result<Option<PendingRefresh>, ()> {
        Ok(self.0.lock().unwrap().pending.clone())
    }
    fn write_pending(&self, value: &PendingRefresh) -> Result<(), ()> {
        let mut state = self.0.lock().unwrap();
        if state.fail_pending_write {
            return Err(());
        }
        state.pending = Some(value.clone());
        Ok(())
    }
    fn clear_pending(&self) -> Result<(), ()> {
        self.0.lock().unwrap().pending = None;
        Ok(())
    }
}
struct TestClock(AtomicU64);
impl Clock for TestClock {
    fn utc_ms(&self) -> u64 {
        self.0.load(Ordering::SeqCst)
    }
    fn monotonic_ms(&self) -> u64 {
        self.utc_ms() - START
    }
}
struct TestIds(AtomicU64);
impl AttemptIds for TestIds {
    fn next(&self) -> Result<String, ()> {
        Ok(format!("{:042}A", self.0.fetch_add(1, Ordering::SeqCst)))
    }
}

struct Server {
    recovery: bool,
    generation: usize,
    current_refresh: String,
    cache: Option<(String, String, Vec<u8>)>,
    requests: Vec<(String, String, Option<String>)>,
    mutations: usize,
    lose_response: bool,
    corrupt: bool,
    revoked: bool,
}
struct MockTransport {
    state: Mutex<Server>,
}
impl MockTransport {
    fn new(recovery: bool) -> Self {
        Self {
            state: Mutex::new(Server {
                recovery,
                generation: 0,
                current_refresh: token('r', 0),
                cache: None,
                requests: vec![],
                mutations: 0,
                lose_response: false,
                corrupt: false,
                revoked: false,
            }),
        }
    }
    fn posts(&self) -> usize {
        self.state
            .lock()
            .unwrap()
            .requests
            .iter()
            .filter(|(_, path, _)| path == "/v1/auth/refresh")
            .count()
    }
}
impl Transport for MockTransport {
    fn execute<'a>(
        &'a self,
        request: HttpRequest,
    ) -> Pin<Box<dyn Future<Output = Result<HttpReply, ()>> + Send + 'a>> {
        Box::pin(async move {
            let mut server = self.state.lock().unwrap();
            let supplied = request
                .body
                .as_ref()
                .and_then(|body| body.get("refreshToken"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            let attempt = request
                .body
                .as_ref()
                .and_then(|body| body.get("refreshAttemptId"))
                .and_then(Value::as_str)
                .map(str::to_owned);
            server
                .requests
                .push((request.api_base, request.path.to_owned(), attempt.clone()));
            if request.path == "/v1/auth/session-capabilities" {
                return Ok(if server.recovery {
                    json_reply(
                        200,
                        json!({"refreshRecovery":{"version":1,"replayWindowSeconds":600,"attemptIdEncoding":"base64url-32"}}),
                    )
                } else {
                    json_reply(404, json!({}))
                });
            }
            assert_eq!(request.path, "/v1/auth/refresh");
            if server.revoked {
                return Ok(json_reply(401, json!({"code":"INVALID_SESSION"})));
            }
            if server.corrupt {
                return Ok(json_reply(500, json!({"code":"INTERNAL_ERROR"})));
            }
            if let Some((old, secret, bytes)) = server.cache.as_ref() {
                if supplied.as_deref() == Some(old.as_str())
                    && attempt.as_deref() == Some(secret.as_str())
                {
                    return Ok(HttpReply {
                        status: 200,
                        body: bytes.clone(),
                    });
                }
            }
            if supplied.as_deref() != Some(server.current_refresh.as_str()) {
                return Ok(json_reply(401, json!({"code":"INVALID_SESSION"})));
            }
            server.generation += 1;
            server.mutations += 1;
            let mut session = tokens(server.generation);
            session.access_expires_at = iso(START + server.generation as u64 * 900_000);
            server.current_refresh = session.refresh_token.clone();
            let bytes = serde_json::to_vec(&session_body(&session)).unwrap();
            server.cache = if server.recovery {
                attempt.map(|id| (supplied.unwrap(), id, bytes.clone()))
            } else {
                None
            };
            if server.lose_response {
                server.lose_response = false;
                return Err(());
            }
            Ok(HttpReply {
                status: 200,
                body: bytes,
            })
        })
    }
}
struct Fixture {
    coordinator: Arc<SessionCoordinator>,
    vault: Arc<MemoryVault>,
    transport: Arc<MockTransport>,
    clock: Arc<TestClock>,
}
impl Fixture {
    fn new(recovery: bool) -> Self {
        let vault = Arc::new(MemoryVault::new());
        let transport = Arc::new(MockTransport::new(recovery));
        let clock = Arc::new(TestClock(AtomicU64::new(START)));
        let coordinator = Arc::new(SessionCoordinator::new(
            vault.clone(),
            transport.clone(),
            clock.clone(),
            Arc::new(TestIds(AtomicU64::new(0))),
        ));
        Self {
            coordinator,
            vault,
            transport,
            clock,
        }
    }
    async fn access(&self) -> Result<AccessSnapshot, AuthError> {
        self.coordinator
            .access(API_BASES[0].into(), None, None)
            .await
    }
}

#[tokio::test]
async fn two_webviews_share_one_rotation_and_one_access_snapshot() {
    let fixture = Fixture::new(true);
    let epoch = fixture.coordinator.snapshot().unwrap().epoch;
    let (main, popout) = tokio::join!(
        fixture
            .coordinator
            .access(API_BASES[0].into(), Some(epoch), None),
        fixture
            .coordinator
            .access(API_BASES[0].into(), Some(epoch), None)
    );
    let main = main.unwrap();
    let popout = popout.unwrap();
    assert!(main.access_token == popout.access_token && main.revision == popout.revision);
    assert_eq!(fixture.transport.posts(), 1);
    assert_eq!(fixture.transport.state.lock().unwrap().mutations, 1);
    assert!(fixture.vault.0.lock().unwrap().refresh.as_deref() == Some(token('r', 1).as_str()));
    assert_eq!(fixture.vault.0.lock().unwrap().clear_count, 0);
}
#[tokio::test]
async fn lost_response_reuses_the_durable_same_operation_and_identical_rotation() {
    let fixture = Fixture::new(true);
    fixture.transport.state.lock().unwrap().lose_response = true;
    let error = fixture.access().await.err().unwrap();
    assert_eq!(error.code, "REFRESH_UNCERTAIN");
    assert!(error.retryable);
    let original = fixture.coordinator.snapshot().unwrap();
    assert_eq!(error.epoch, Some(original.epoch));
    assert_eq!(error.revision, Some(original.revision));
    let pending = fixture.vault.0.lock().unwrap().pending.clone().unwrap();
    let PendingOperation::RecoveryV1 { attempt_id, .. } = &pending.operation else {
        panic!("expected recoverable operation");
    };
    assert!(fixture.vault.0.lock().unwrap().refresh.as_deref() == Some(token('r', 0).as_str()));
    let result = fixture.access().await.unwrap();
    assert!(result.access_token == token('a', 1));
    let server = fixture.transport.state.lock().unwrap();
    assert_eq!(server.mutations, 1);
    assert_eq!(
        server
            .requests
            .iter()
            .filter(|(_, path, _)| path == "/v1/auth/refresh")
            .count(),
        2
    );
    let ids: Vec<_> = server
        .requests
        .iter()
        .filter(|(_, path, _)| path == "/v1/auth/refresh")
        .map(|(_, _, id)| id.as_deref())
        .collect();
    assert!(ids == vec![Some(attempt_id.as_str()), Some(attempt_id.as_str())]);
}
#[tokio::test]
async fn a_restart_resumes_the_same_secure_pending_operation() {
    let fixture = Fixture::new(true);
    fixture.transport.state.lock().unwrap().lose_response = true;
    assert!(fixture.access().await.is_err());
    let restarted = SessionCoordinator::new(
        fixture.vault.clone(),
        fixture.transport.clone(),
        fixture.clock.clone(),
        Arc::new(TestIds(AtomicU64::new(999))),
    );
    assert!(
        restarted
            .access(API_BASES[0].into(), None, None)
            .await
            .unwrap()
            .access_token
            == token('a', 1)
    );
    assert_eq!(fixture.transport.state.lock().unwrap().mutations, 1);
}
#[tokio::test]
async fn trusted_reserve_recovery_checks_its_capability_and_keeps_the_same_secret() {
    let fixture = Fixture::new(true);
    fixture.transport.state.lock().unwrap().lose_response = true;
    assert!(fixture.access().await.is_err());
    let result = fixture
        .coordinator
        .access(API_BASES[1].into(), None, None)
        .await
        .unwrap();
    assert!(result.access_token == token('a', 1));
    let server = fixture.transport.state.lock().unwrap();
    let posts: Vec<_> = server
        .requests
        .iter()
        .filter(|(_, path, _)| path == "/v1/auth/refresh")
        .collect();
    assert_eq!(posts[0].0, API_BASES[0]);
    assert_eq!(posts[1].0, API_BASES[1]);
    assert!(posts[0].2 == posts[1].2);
    assert_eq!(server.mutations, 1);
}
#[tokio::test]
async fn an_old_or_rolled_back_server_never_receives_a_pending_replay() {
    let fixture = Fixture::new(true);
    fixture.transport.state.lock().unwrap().lose_response = true;
    assert!(fixture.access().await.is_err());
    fixture.transport.state.lock().unwrap().recovery = false;
    let error = fixture
        .coordinator
        .access(API_BASES[1].into(), None, None)
        .await
        .err()
        .unwrap();
    assert_eq!(error.code, "REFRESH_UNCERTAIN");
    assert!(error.retryable);
    assert_eq!(fixture.transport.posts(), 1);
    assert!(fixture.vault.0.lock().unwrap().pending.is_some());
    assert_eq!(fixture.vault.0.lock().unwrap().clear_count, 0);
    fixture.transport.state.lock().unwrap().recovery = true;
    assert!(fixture.access().await.is_ok());
}
#[tokio::test]
async fn legacy_unknown_response_is_not_replayed_or_declared_retryable() {
    let fixture = Fixture::new(false);
    fixture.transport.state.lock().unwrap().lose_response = true;
    let error = fixture.access().await.err().unwrap();
    assert_eq!(error.code, "REFRESH_UNCERTAIN");
    assert!(!error.retryable);
    assert_eq!(fixture.transport.posts(), 1);
    assert!(fixture
        .transport
        .state
        .lock()
        .unwrap()
        .requests
        .last()
        .unwrap()
        .2
        .is_none());
    let marker = fixture.vault.0.lock().unwrap().pending.clone().unwrap();
    assert!(matches!(
        marker.operation,
        PendingOperation::LegacyNonReplayable
    ));
    // The actual OS adapter serializes this durable record across process restarts.
    let encoded = serde_json::to_vec(&marker).unwrap();
    let decoded: PendingRefresh = serde_json::from_slice(&encoded).unwrap();
    fixture.vault.0.lock().unwrap().pending = Some(decoded);
    let next_window = fixture.access().await.err().unwrap();
    assert_eq!(next_window.code, "REFRESH_UNCERTAIN");
    assert!(!next_window.retryable);
    assert_eq!(fixture.transport.posts(), 1);
    assert_eq!(fixture.vault.0.lock().unwrap().clear_count, 0);
    assert!(fixture.vault.0.lock().unwrap().refresh.is_some());
}
#[tokio::test]
async fn a_legacy_marker_survives_restart_and_cannot_upgrade_to_a_recovery_operation() {
    let fixture = Fixture::new(false);
    fixture.transport.state.lock().unwrap().lose_response = true;
    assert_eq!(
        fixture.access().await.err().unwrap().code,
        "REFRESH_UNCERTAIN"
    );
    fixture.transport.state.lock().unwrap().recovery = true;
    let restarted = SessionCoordinator::new(
        fixture.vault.clone(),
        fixture.transport.clone(),
        fixture.clock.clone(),
        Arc::new(TestIds(AtomicU64::new(999))),
    );
    let error = restarted
        .access(API_BASES[1].into(), None, None)
        .await
        .err()
        .unwrap();
    assert_eq!(error.code, "REFRESH_UNCERTAIN");
    assert!(!error.retryable);
    assert_eq!(fixture.transport.posts(), 1);
    assert_eq!(fixture.transport.state.lock().unwrap().mutations, 1);
    assert_eq!(fixture.vault.0.lock().unwrap().clear_count, 0);
    assert!(matches!(
        fixture
            .vault
            .0
            .lock()
            .unwrap()
            .pending
            .as_ref()
            .unwrap()
            .operation,
        PendingOperation::LegacyNonReplayable
    ));
}
#[tokio::test]
async fn a_legacy_marker_must_be_durable_before_post_and_is_removed_only_after_success() {
    let fixture = Fixture::new(false);
    fixture.vault.0.lock().unwrap().fail_pending_write = true;
    assert_eq!(fixture.access().await.err().unwrap().code, "STORAGE_FAILED");
    assert_eq!(fixture.transport.posts(), 0);
    fixture.vault.0.lock().unwrap().fail_pending_write = false;
    assert!(fixture.access().await.is_ok());
    assert_eq!(fixture.transport.posts(), 1);
    assert!(fixture.vault.0.lock().unwrap().refresh.as_deref() == Some(token('r', 1).as_str()));
    assert!(fixture.vault.0.lock().unwrap().pending.is_none());
}
#[tokio::test]
async fn explicit_login_or_logout_can_resolve_a_nonreplayable_legacy_marker_with_cas() {
    for login in [false, true] {
        let fixture = Fixture::new(false);
        fixture.transport.state.lock().unwrap().lose_response = true;
        assert!(fixture.access().await.is_err());
        let state = fixture.coordinator.snapshot().unwrap();
        if login {
            let begin = fixture.coordinator.begin_login(Some(state.epoch)).unwrap();
            let committed = fixture
                .coordinator
                .commit_login(begin.epoch, tokens(9), "new-user".into())
                .unwrap();
            assert!(committed.access_token == token('a', 9));
            assert_eq!(
                fixture
                    .coordinator
                    .clear(state.epoch, Some(state.revision))
                    .err()
                    .unwrap()
                    .code,
                "SESSION_CHANGED"
            );
        } else {
            assert!(
                !fixture
                    .coordinator
                    .clear(state.epoch, Some(state.revision))
                    .unwrap()
                    .has_session
            );
        }
        assert!(fixture.vault.0.lock().unwrap().pending.is_none());
        assert_eq!(fixture.transport.posts(), 1);
    }
}
#[tokio::test]
async fn corrupt_cache_and_expired_tickets_do_not_clear_credentials_or_invent_operations() {
    let fixture = Fixture::new(true);
    fixture.transport.state.lock().unwrap().lose_response = true;
    assert!(fixture.access().await.is_err());
    fixture.transport.state.lock().unwrap().corrupt = true;
    assert!(fixture.access().await.err().unwrap().retryable);
    assert_eq!(fixture.vault.0.lock().unwrap().clear_count, 0);
    assert!(fixture.vault.0.lock().unwrap().pending.is_some());
    fixture.clock.0.store(START + 600_001, Ordering::SeqCst);
    let error = fixture.access().await.err().unwrap();
    assert!(!error.retryable);
    assert_eq!(fixture.transport.posts(), 2);
    assert!(fixture.vault.0.lock().unwrap().pending.is_some());
}
#[tokio::test]
async fn pending_storage_failure_prevents_the_post_and_refresh_write_failure_is_recoverable() {
    let fixture = Fixture::new(true);
    fixture.vault.0.lock().unwrap().fail_pending_write = true;
    assert_eq!(fixture.access().await.err().unwrap().code, "STORAGE_FAILED");
    assert_eq!(fixture.transport.posts(), 0);
    fixture.vault.0.lock().unwrap().fail_pending_write = false;
    fixture.vault.0.lock().unwrap().fail_write = true;
    let error = fixture.access().await.err().unwrap();
    assert_eq!(error.code, "STORAGE_FAILED");
    assert!(error.retryable);
    assert!(fixture.vault.0.lock().unwrap().pending.is_some());
    assert_eq!(fixture.transport.state.lock().unwrap().mutations, 1);
    fixture.vault.0.lock().unwrap().fail_write = false;
    assert!(fixture.access().await.is_ok());
    assert_eq!(fixture.transport.state.lock().unwrap().mutations, 1);
}
#[tokio::test]
async fn stale_401_callers_reuse_the_new_access_without_refresh_churn() {
    let fixture = Fixture::new(true);
    let first = fixture.access().await.unwrap();
    let second = fixture
        .coordinator
        .access(
            API_BASES[0].into(),
            Some(first.epoch),
            Some(first.access_token.clone()),
        )
        .await
        .unwrap();
    assert!(second.access_token != first.access_token);
    assert_eq!(fixture.transport.posts(), 2);
    let (a, b) = tokio::join!(
        fixture.coordinator.access(
            API_BASES[0].into(),
            Some(first.epoch),
            Some(first.access_token.clone())
        ),
        fixture.coordinator.access(
            API_BASES[0].into(),
            Some(first.epoch),
            Some(first.access_token)
        )
    );
    assert!(
        a.unwrap().access_token == second.access_token
            && b.unwrap().access_token == second.access_token
    );
    assert_eq!(fixture.transport.posts(), 2);
    assert_eq!(
        fixture
            .coordinator
            .clear(second.epoch, Some(first.revision))
            .err()
            .unwrap()
            .code,
        "SESSION_CHANGED"
    );
    assert!(fixture.vault.0.lock().unwrap().refresh.is_some());
}
#[tokio::test]
async fn expiration_rotates_once_and_account_switch_never_silently_adopts_new_user() {
    let fixture = Fixture::new(true);
    let first = fixture.access().await.unwrap();
    fixture.clock.0.store(START + 900_001, Ordering::SeqCst);
    assert!(fixture.access().await.unwrap().access_token != first.access_token);
    assert_eq!(fixture.transport.posts(), 2);
    let next = fixture.coordinator.begin_login(Some(first.epoch)).unwrap();
    let mut login = tokens(9);
    login.access_expires_at = iso(fixture.clock.utc_ms() + 900_000);
    fixture
        .coordinator
        .commit_login(next.epoch, login, "other-account".into())
        .unwrap();
    assert_eq!(
        fixture
            .coordinator
            .access(API_BASES[0].into(), Some(first.epoch), None)
            .await
            .err()
            .unwrap()
            .code,
        "SESSION_CHANGED"
    );
    assert_eq!(
        fixture
            .coordinator
            .bind_user(
                next.epoch,
                fixture.coordinator.snapshot().unwrap().revision,
                "old-account".into()
            )
            .err()
            .unwrap()
            .code,
        "SESSION_CHANGED"
    );
    assert!(fixture.access().await.unwrap().user_id.as_deref() == Some("other-account"));
}
#[tokio::test]
async fn explicit_logout_invalidates_old_epochs_and_storage_failure_is_not_false_success() {
    let fixture = Fixture::new(true);
    let first = fixture.access().await.unwrap();
    fixture.vault.0.lock().unwrap().fail_clear = true;
    assert_eq!(
        fixture
            .coordinator
            .clear(first.epoch, None)
            .err()
            .unwrap()
            .code,
        "STORAGE_FAILED"
    );
    let state = fixture.coordinator.snapshot().unwrap();
    assert!(!state.has_session);
    assert!(state.epoch != first.epoch);
    assert_eq!(fixture.access().await.err().unwrap().code, "UNAUTHORIZED");
    fixture.vault.0.lock().unwrap().fail_clear = false;
    assert!(fixture.coordinator.clear(state.epoch, None).is_ok());
    assert!(fixture.vault.0.lock().unwrap().refresh.is_none());
}
#[tokio::test]
async fn revocation_clears_only_the_current_credential() {
    let fixture = Fixture::new(true);
    fixture.transport.state.lock().unwrap().revoked = true;
    assert_eq!(fixture.access().await.err().unwrap().code, "UNAUTHORIZED");
    assert!(fixture.vault.0.lock().unwrap().refresh.is_none());
    assert!(fixture.vault.0.lock().unwrap().pending.is_none());
}
#[test]
fn stale_qr_approval_and_failed_login_writer_cannot_replace_current_login() {
    let fixture = Fixture::new(true);
    let old = fixture.coordinator.snapshot().unwrap();
    let newer = fixture.coordinator.begin_login(Some(old.epoch)).unwrap();
    assert_eq!(
        fixture
            .coordinator
            .begin_login(Some(old.epoch))
            .err()
            .unwrap()
            .code,
        "SESSION_CHANGED"
    );
    fixture.vault.0.lock().unwrap().fail_write = true;
    assert_eq!(
        fixture
            .coordinator
            .commit_login(newer.epoch, tokens(5), "new-account".into())
            .err()
            .unwrap()
            .code,
        "STORAGE_FAILED"
    );
    assert!(fixture.vault.0.lock().unwrap().refresh.as_deref() == Some(token('r', 0).as_str()));
}

#[tokio::test]
async fn login_commit_invalidates_an_old_account_bootstrapped_during_login() {
    let fixture = Fixture::new(true);
    let initial = fixture.coordinator.snapshot().unwrap();
    let intent = fixture
        .coordinator
        .begin_login(Some(initial.epoch))
        .unwrap();
    let old_bootstrap = fixture.access().await.unwrap();
    assert_eq!(old_bootstrap.epoch, intent.epoch);
    fixture
        .coordinator
        .bind_user(
            old_bootstrap.epoch,
            old_bootstrap.revision,
            "old-account".into(),
        )
        .unwrap();
    let committed = fixture
        .coordinator
        .commit_login(intent.epoch, tokens(9), "new-account".into())
        .unwrap();
    assert!(committed.epoch > intent.epoch);
    assert_eq!(
        fixture
            .coordinator
            .access(API_BASES[0].into(), Some(old_bootstrap.epoch), None)
            .await
            .err()
            .unwrap()
            .code,
        "SESSION_CHANGED"
    );
    assert_eq!(fixture.transport.posts(), 1);
    assert!(committed.user_id.as_deref() == Some("new-account"));
}
#[tokio::test]
async fn a_scheduled_call_boundary_rejects_login_logout_changes_but_accepts_refresh_and_guests() {
    let fixture = Fixture::new(true);
    let owner = fixture.coordinator.snapshot().unwrap();
    fixture.coordinator.guard_epoch(owner.epoch).unwrap();
    fixture.access().await.unwrap();
    fixture.coordinator.guard_epoch(owner.epoch).unwrap();
    let intent = fixture.coordinator.begin_login(Some(owner.epoch)).unwrap();
    assert_eq!(
        fixture
            .coordinator
            .guard_epoch(owner.epoch)
            .err()
            .unwrap()
            .code,
        "SESSION_CHANGED"
    );
    fixture.coordinator.guard_epoch(intent.epoch).unwrap();
    let login = fixture
        .coordinator
        .commit_login(intent.epoch, tokens(9), "new-account".into())
        .unwrap();
    assert_eq!(
        fixture
            .coordinator
            .guard_epoch(intent.epoch)
            .err()
            .unwrap()
            .code,
        "SESSION_CHANGED"
    );
    fixture.coordinator.guard_epoch(login.epoch).unwrap();
    let guest = fixture.coordinator.clear(login.epoch, None).unwrap();
    assert_eq!(
        fixture
            .coordinator
            .guard_epoch(login.epoch)
            .err()
            .unwrap()
            .code,
        "SESSION_CHANGED"
    );
    assert!(!guest.has_session);
    fixture.coordinator.guard_epoch(guest.epoch).unwrap();
    assert_eq!(fixture.transport.posts(), 1);
}
#[test]
fn only_local_trusted_windows_and_packaged_api_origins_are_eligible() {
    for label in ["main", "call-popout", "call-placeholder-window"] {
        assert!(trusted_surface(
            label,
            "tauri://localhost/index.html",
            false
        ));
        assert!(trusted_surface(label, "http://tauri.localhost/", false));
    }
    for (label, url) in [
        ("notifications", "tauri://localhost/"),
        ("food", "tauri://localhost/"),
        ("main", "https://evil.test/"),
        ("main", "https://tauri.localhost.evil.test/"),
        ("main", "http://user@tauri.localhost/"),
        ("main", "http://127.0.0.1:1420/"),
    ] {
        assert!(!trusted_surface(label, url, false));
    }
    assert!(trusted_surface("main", "http://127.0.0.1:1420/", true));
    let ids = SecureAttemptIds;
    let a = ids.next().unwrap();
    let b = ids.next().unwrap();
    assert!(valid_attempt(&a) && valid_attempt(&b) && a != b);
}

struct HeldTransport {
    arrived: tokio::sync::Notify,
    release: tokio::sync::Notify,
    reject: bool,
}
impl Transport for HeldTransport {
    fn execute<'a>(
        &'a self,
        request: HttpRequest,
    ) -> Pin<Box<dyn Future<Output = Result<HttpReply, ()>> + Send + 'a>> {
        Box::pin(async move {
            if request.body.is_none() {
                return Ok(json_reply(
                    200,
                    json!({"refreshRecovery":{"version":1,"replayWindowSeconds":600,"attemptIdEncoding":"base64url-32"}}),
                ));
            }
            self.arrived.notify_one();
            self.release.notified().await;
            Ok(if self.reject {
                json_reply(401, json!({"code":"INVALID_SESSION"}))
            } else {
                json_reply(200, session_body(&tokens(1)))
            })
        })
    }
}
#[tokio::test]
async fn a_call_owner_boundary_does_not_wait_for_an_unrelated_refresh_http_request() {
    let vault = Arc::new(MemoryVault::new());
    let transport = Arc::new(HeldTransport {
        arrived: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
        reject: false,
    });
    let coordinator = Arc::new(SessionCoordinator::new(
        vault,
        transport.clone(),
        Arc::new(TestClock(AtomicU64::new(START))),
        Arc::new(TestIds(AtomicU64::new(0))),
    ));
    let owner = coordinator.snapshot().unwrap();
    let work = coordinator.clone();
    let pending = tokio::spawn(async move {
        work.access(API_BASES[0].into(), Some(owner.epoch), None)
            .await
    });
    transport.arrived.notified().await;
    let start = Instant::now();
    coordinator.guard_epoch(owner.epoch).unwrap();
    let intent = coordinator.begin_login(Some(owner.epoch)).unwrap();
    assert_eq!(
        coordinator.guard_epoch(owner.epoch).err().unwrap().code,
        "SESSION_CHANGED"
    );
    coordinator.guard_epoch(intent.epoch).unwrap();
    assert!(start.elapsed() < Duration::from_secs(1));
    pending.abort();
    assert!(pending.await.err().unwrap().is_cancelled());
}
#[tokio::test]
async fn late_success_or_401_after_another_window_login_preserves_the_new_credential() {
    for reject in [false, true] {
        let vault = Arc::new(MemoryVault::new());
        let transport = Arc::new(HeldTransport {
            arrived: tokio::sync::Notify::new(),
            release: tokio::sync::Notify::new(),
            reject,
        });
        let coordinator = Arc::new(SessionCoordinator::new(
            vault.clone(),
            transport.clone(),
            Arc::new(TestClock(AtomicU64::new(START))),
            Arc::new(TestIds(AtomicU64::new(0))),
        ));
        let old = coordinator.snapshot().unwrap();
        let work = coordinator.clone();
        let pending = tokio::spawn(async move {
            work.access(API_BASES[0].into(), Some(old.epoch), None)
                .await
        });
        transport.arrived.notified().await;
        let login = coordinator.begin_login(Some(old.epoch)).unwrap();
        coordinator
            .commit_login(login.epoch, tokens(9), "new-account".into())
            .unwrap();
        transport.release.notify_one();
        assert_eq!(
            pending.await.unwrap().err().unwrap().code,
            "SESSION_CHANGED"
        );
        assert!(vault.0.lock().unwrap().refresh.as_deref() == Some(token('r', 9).as_str()));
        assert_eq!(vault.0.lock().unwrap().clear_count, 0);
    }
}
#[tokio::test]
async fn a_late_refresh_after_explicit_logout_cannot_restore_authentication() {
    let vault = Arc::new(MemoryVault::new());
    let transport = Arc::new(HeldTransport {
        arrived: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
        reject: false,
    });
    let coordinator = Arc::new(SessionCoordinator::new(
        vault.clone(),
        transport.clone(),
        Arc::new(TestClock(AtomicU64::new(START))),
        Arc::new(TestIds(AtomicU64::new(0))),
    ));
    let old = coordinator.snapshot().unwrap();
    let work = coordinator.clone();
    let pending = tokio::spawn(async move {
        work.access(API_BASES[0].into(), Some(old.epoch), None)
            .await
    });
    transport.arrived.notified().await;
    coordinator.clear(old.epoch, None).unwrap();
    transport.release.notify_one();
    assert_eq!(
        pending.await.unwrap().err().unwrap().code,
        "SESSION_CHANGED"
    );
    assert!(!coordinator.snapshot().unwrap().has_session);
    assert!(vault.0.lock().unwrap().refresh.is_none());
}

struct CancelTransport {
    backend: Arc<MockTransport>,
    entered: tokio::sync::Notify,
    hold_first: AtomicBool,
}
impl Transport for CancelTransport {
    fn execute<'a>(
        &'a self,
        request: HttpRequest,
    ) -> Pin<Box<dyn Future<Output = Result<HttpReply, ()>> + Send + 'a>> {
        Box::pin(async move {
            let post = request.body.is_some();
            let reply = self.backend.execute(request).await?;
            if post && self.hold_first.swap(false, Ordering::SeqCst) {
                self.entered.notify_one();
                std::future::pending::<()>().await;
            }
            Ok(reply)
        })
    }
}

#[tokio::test]
async fn cancelling_a_committed_request_keeps_the_durable_operation_for_the_next_window() {
    let vault = Arc::new(MemoryVault::new());
    let backend = Arc::new(MockTransport::new(true));
    let transport = Arc::new(CancelTransport {
        backend: backend.clone(),
        entered: tokio::sync::Notify::new(),
        hold_first: AtomicBool::new(true),
    });
    let coordinator = Arc::new(SessionCoordinator::new(
        vault.clone(),
        transport.clone(),
        Arc::new(TestClock(AtomicU64::new(START))),
        Arc::new(TestIds(AtomicU64::new(0))),
    ));
    let worker = coordinator.clone();
    let pending = tokio::spawn(async move { worker.access(API_BASES[0].into(), None, None).await });
    transport.entered.notified().await;
    pending.abort();
    assert!(pending.await.err().unwrap().is_cancelled());
    assert!(vault.0.lock().unwrap().pending.is_some());
    assert!(coordinator
        .access(API_BASES[0].into(), None, None)
        .await
        .is_ok());
    assert_eq!(backend.state.lock().unwrap().mutations, 1);
}

#[tokio::test]
async fn a_queued_window_cannot_repost_a_cancelled_committed_legacy_operation() {
    let vault = Arc::new(MemoryVault::new());
    let backend = Arc::new(MockTransport::new(false));
    let transport = Arc::new(CancelTransport {
        backend: backend.clone(),
        entered: tokio::sync::Notify::new(),
        hold_first: AtomicBool::new(true),
    });
    let coordinator = Arc::new(SessionCoordinator::new(
        vault.clone(),
        transport.clone(),
        Arc::new(TestClock(AtomicU64::new(START))),
        Arc::new(TestIds(AtomicU64::new(0))),
    ));
    let first = coordinator.clone();
    let active = tokio::spawn(async move { first.access(API_BASES[0].into(), None, None).await });
    transport.entered.notified().await;
    let second = coordinator.clone();
    let queued = tokio::spawn(async move { second.access(API_BASES[0].into(), None, None).await });
    tokio::task::yield_now().await;
    assert!(!queued.is_finished());
    active.abort();
    assert!(active.await.err().unwrap().is_cancelled());
    let error = queued.await.unwrap().err().unwrap();
    assert_eq!(error.code, "REFRESH_UNCERTAIN");
    assert!(!error.retryable);
    assert_eq!(backend.posts(), 1);
    assert_eq!(backend.state.lock().unwrap().mutations, 1);
    assert_eq!(vault.0.lock().unwrap().clear_count, 0);
    assert!(matches!(
        vault.0.lock().unwrap().pending.as_ref().unwrap().operation,
        PendingOperation::LegacyNonReplayable
    ));
}

#[tokio::test]
async fn a_legacy_http_deadline_preserves_a_marker_that_no_later_window_can_repost() {
    let vault = Arc::new(MemoryVault::new());
    let backend = Arc::new(MockTransport::new(false));
    let transport = Arc::new(CancelTransport {
        backend: backend.clone(),
        entered: tokio::sync::Notify::new(),
        hold_first: AtomicBool::new(true),
    });
    let coordinator = SessionCoordinator::new(
        vault.clone(),
        transport,
        Arc::new(TestClock(AtomicU64::new(START))),
        Arc::new(TestIds(AtomicU64::new(0))),
    );
    let error = coordinator
        .access(API_BASES[0].into(), None, None)
        .await
        .err()
        .unwrap();
    assert_eq!(error.code, "REFRESH_UNCERTAIN");
    assert!(!error.retryable);
    assert_eq!(
        coordinator
            .access(API_BASES[0].into(), None, None)
            .await
            .err()
            .unwrap()
            .code,
        "REFRESH_UNCERTAIN"
    );
    assert_eq!(backend.posts(), 1);
    assert_eq!(vault.0.lock().unwrap().clear_count, 0);
    assert!(vault.0.lock().unwrap().pending.is_some());
}

#[tokio::test]
async fn the_whole_http_deadline_preserves_a_committed_operation_for_recovery() {
    let vault = Arc::new(MemoryVault::new());
    let backend = Arc::new(MockTransport::new(true));
    let transport = Arc::new(CancelTransport {
        backend: backend.clone(),
        entered: tokio::sync::Notify::new(),
        hold_first: AtomicBool::new(true),
    });
    let coordinator = SessionCoordinator::new(
        vault.clone(),
        transport,
        Arc::new(TestClock(AtomicU64::new(START))),
        Arc::new(TestIds(AtomicU64::new(0))),
    );
    let started = Instant::now();
    let error = coordinator
        .access(API_BASES[0].into(), None, None)
        .await
        .err()
        .unwrap();
    assert_eq!(error.code, "REFRESH_UNCERTAIN");
    assert!(error.retryable);
    assert!(
        started.elapsed() >= Duration::from_secs(15) && started.elapsed() < Duration::from_secs(20)
    );
    assert!(vault.0.lock().unwrap().pending.is_some());
    assert!(coordinator
        .access(API_BASES[0].into(), None, None)
        .await
        .is_ok());
    assert_eq!(backend.state.lock().unwrap().mutations, 1);
}

#[tokio::test]
async fn unexpected_origins_never_receive_any_transport_call() {
    let fixture = Fixture::new(true);
    for base in [
        "http://127.0.0.1:8790/api",
        "https://evil.test/api",
        "https://freetalk.185-225-201-129.sslip.io.evil.test/api",
        "https://user:password@freetalk.185-225-201-129.sslip.io/api",
    ] {
        assert_eq!(
            fixture
                .coordinator
                .access(base.into(), None, None)
                .await
                .err()
                .unwrap()
                .code,
            "INVALID_ARGUMENT"
        );
    }
    assert!(fixture.transport.state.lock().unwrap().requests.is_empty());
}
