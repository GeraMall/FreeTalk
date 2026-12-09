//! Process-wide native session rotation. Never log or derive Debug for credential payloads.
use chrono::DateTime;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    future::Future,
    pin::Pin,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

pub const API_BASES: [&str; 2] = [
    "https://freetalk.185-225-201-129.sslip.io/api",
    "https://freetalk.191-44-38-60.sslip.io/api",
];
pub fn trusted_surface(label: &str, raw_url: &str, allow_development: bool) -> bool {
    let Ok(url) = url::Url::parse(raw_url) else {
        return false;
    };
    if !["main", "call-popout", "call-placeholder-window"].contains(&label)
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return false;
    }
    let local =
        (url.scheme() == "tauri" && url.host_str() == Some("localhost") && url.port().is_none())
            || (["http", "https"].contains(&url.scheme())
                && url.host_str() == Some("tauri.localhost")
                && url.port().is_none());
    local
        || (allow_development
            && url.scheme() == "http"
            && [Some("localhost"), Some("127.0.0.1")].contains(&url.host_str())
            && url.port() == Some(1420))
}
const MAX_BODY: usize = 64 * 1024;
const EARLY_REFRESH_MS: u64 = 30_000;

#[derive(Clone, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AuthError {
    pub code: &'static str,
    pub message: &'static str,
    pub status: u16,
    pub retryable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub epoch: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<u64>,
}
impl AuthError {
    fn changed() -> Self {
        Self {
            code: "SESSION_CHANGED",
            message: "Сеанс изменился.",
            status: 409,
            retryable: false,
            epoch: None,
            revision: None,
        }
    }
    fn storage() -> Self {
        Self {
            code: "STORAGE_FAILED",
            message: "Не удалось сохранить защищённый сеанс.",
            status: 503,
            retryable: false,
            epoch: None,
            revision: None,
        }
    }
    fn unavailable() -> Self {
        Self {
            code: "SERVER_UNAVAILABLE",
            message: "Сервер временно недоступен.",
            status: 503,
            retryable: true,
            epoch: None,
            revision: None,
        }
    }
    fn uncertain(retryable: bool) -> Self {
        Self {
            code: "REFRESH_UNCERTAIN",
            message: "Не удалось подтвердить восстановление сеанса.",
            status: 503,
            retryable,
            epoch: None,
            revision: None,
        }
    }
    fn unauthorized() -> Self {
        Self {
            code: "UNAUTHORIZED",
            message: "Требуется повторный вход.",
            status: 401,
            retryable: false,
            epoch: None,
            revision: None,
        }
    }
    fn invalid() -> Self {
        Self {
            code: "INVALID_ARGUMENT",
            message: "Некорректные параметры сеанса.",
            status: 400,
            retryable: false,
            epoch: None,
            revision: None,
        }
    }
    pub fn forbidden() -> Self {
        Self {
            code: "FORBIDDEN",
            message: "Недопустимое окно приложения.",
            status: 403,
            retryable: false,
            epoch: None,
            revision: None,
        }
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTokens {
    pub access_token: String,
    pub refresh_token: String,
    pub access_expires_at: String,
    pub refresh_expires_at: String,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessSnapshot {
    pub epoch: u64,
    pub revision: u64,
    pub user_id: Option<String>,
    pub access_token: String,
    pub access_expires_at: String,
    pub refresh_expires_at: String,
}
#[derive(Clone, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionState {
    pub epoch: u64,
    pub revision: u64,
    pub has_session: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingRefresh {
    pub schema: u8,
    pub refresh_token: String,
    pub api_base: String,
    pub created_at_ms: u64,
    pub operation: PendingOperation,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PendingOperation {
    RecoveryV1 {
        attempt_id: String,
        replay_window_seconds: u64,
    },
    // Legacy servers cannot prove whether a failed POST rotated the credential.
    // Persist this before sending; it must never become a replayable operation.
    LegacyNonReplayable,
}
pub trait Vault: Send + Sync {
    fn read_refresh(&self) -> Result<Option<String>, ()>;
    fn write_refresh(&self, value: &str) -> Result<(), ()>;
    fn clear_refresh(&self) -> Result<(), ()>;
    fn read_pending(&self) -> Result<Option<PendingRefresh>, ()>;
    fn write_pending(&self, value: &PendingRefresh) -> Result<(), ()>;
    fn clear_pending(&self) -> Result<(), ()>;
}
pub struct HttpRequest {
    pub api_base: String,
    pub path: &'static str,
    pub body: Option<Value>,
}
pub struct HttpReply {
    pub status: u16,
    pub body: Vec<u8>,
}
pub trait Transport: Send + Sync {
    fn execute<'a>(
        &'a self,
        request: HttpRequest,
    ) -> Pin<Box<dyn Future<Output = Result<HttpReply, ()>> + Send + 'a>>;
}
pub trait Clock: Send + Sync {
    fn utc_ms(&self) -> u64;
    fn monotonic_ms(&self) -> u64;
}
pub struct SystemClock {
    started: Instant,
}
impl Default for SystemClock {
    fn default() -> Self {
        Self {
            started: Instant::now(),
        }
    }
}
impl Clock for SystemClock {
    fn utc_ms(&self) -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64
    }
    fn monotonic_ms(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }
}
pub trait AttemptIds: Send + Sync {
    fn next(&self) -> Result<String, ()>;
}
pub struct SecureAttemptIds;
impl AttemptIds for SecureAttemptIds {
    fn next(&self) -> Result<String, ()> {
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes).map_err(|_| ())?;
        const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        let mut encoded = String::with_capacity(43);
        let mut accumulator = 0u32;
        let mut bits = 0;
        for byte in bytes {
            accumulator = (accumulator << 8) | byte as u32;
            bits += 8;
            while bits >= 6 {
                bits -= 6;
                encoded.push(ALPHABET[((accumulator >> bits) & 63) as usize] as char);
            }
        }
        if bits > 0 {
            encoded.push(ALPHABET[((accumulator << (6 - bits)) & 63) as usize] as char);
        }
        Ok(encoded)
    }
}

struct Cache {
    snapshot: AccessSnapshot,
    utc_deadline: u64,
    monotonic_deadline: u64,
}
struct State {
    epoch: u64,
    revision: u64,
    observed_refresh: Option<String>,
    cache: Option<Cache>,
    user_id: Option<String>,
    signed_out: bool,
}
struct Capture {
    epoch: u64,
    revision: u64,
    refresh: String,
    user_id: Option<String>,
}
pub struct SessionCoordinator {
    vault: Arc<dyn Vault>,
    transport: Arc<dyn Transport>,
    clock: Arc<dyn Clock>,
    ids: Arc<dyn AttemptIds>,
    state: Mutex<State>,
    refresh_gate: tokio::sync::Mutex<()>,
}
impl SessionCoordinator {
    pub fn new(
        vault: Arc<dyn Vault>,
        transport: Arc<dyn Transport>,
        clock: Arc<dyn Clock>,
        ids: Arc<dyn AttemptIds>,
    ) -> Self {
        Self {
            vault,
            transport,
            clock,
            ids,
            state: Mutex::new(State {
                epoch: 0,
                revision: 0,
                observed_refresh: None,
                cache: None,
                user_id: None,
                signed_out: false,
            }),
            refresh_gate: tokio::sync::Mutex::new(()),
        }
    }
    fn sync_vault(&self, state: &mut State) -> Result<Option<String>, AuthError> {
        let current = self
            .vault
            .read_refresh()
            .map_err(|_| AuthError::storage())?;
        if current != state.observed_refresh {
            state.observed_refresh = current.clone();
            state.revision += 1;
            // External/legacy credential changes invalidate account ownership, not only access.
            state.epoch += 1;
            state.cache = None;
            state.user_id = None;
            state.signed_out = false;
        }
        Ok(current)
    }
    fn public_state(state: &State, current: &Option<String>) -> SessionState {
        SessionState {
            epoch: state.epoch,
            revision: state.revision,
            has_session: current.is_some() && !state.signed_out,
        }
    }
    pub fn snapshot(&self) -> Result<SessionState, AuthError> {
        let mut state = self.state.lock().map_err(|_| AuthError::storage())?;
        let current = self.sync_vault(&mut state)?;
        Ok(Self::public_state(&state, &current))
    }
    /// A scheduled native window transition must still belong to its captured account.
    /// This short in-memory check never waits for HTTP, storage or the refresh gate.
    pub fn guard_epoch(&self, expected_epoch: u64) -> Result<(), AuthError> {
        let state = self.state.lock().map_err(|_| AuthError::storage())?;
        if state.epoch != expected_epoch {
            return Err(AuthError::changed());
        }
        Ok(())
    }
    pub fn begin_login(&self, expected_epoch: Option<u64>) -> Result<SessionState, AuthError> {
        let mut state = self.state.lock().map_err(|_| AuthError::storage())?;
        let current = self.sync_vault(&mut state)?;
        if expected_epoch.is_some_and(|epoch| epoch != state.epoch) {
            return Err(AuthError::changed());
        }
        state.epoch += 1;
        state.cache = None;
        state.user_id = None;
        Ok(Self::public_state(&state, &current))
    }
    pub fn commit_login(
        &self,
        expected_epoch: u64,
        session: SessionTokens,
        user_id: String,
    ) -> Result<AccessSnapshot, AuthError> {
        validate_tokens(&session)?;
        validate_user(&user_id)?;
        let mut state = self.state.lock().map_err(|_| AuthError::storage())?;
        self.sync_vault(&mut state)?;
        if state.epoch != expected_epoch {
            return Err(AuthError::changed());
        }
        self.vault
            .write_refresh(&session.refresh_token)
            .map_err(|_| AuthError::storage())?;
        // An unbound WebView may have restored the prior account while login was pending.
        // The commit is a second ownership barrier, adopted only by the explicit login caller.
        state.epoch += 1;
        state.observed_refresh = Some(session.refresh_token.clone());
        state.revision += 1;
        state.signed_out = false;
        state.user_id = Some(user_id);
        let _ = self.vault.clear_pending();
        self.cache_session(&mut state, &session)
    }
    pub fn bind_user(
        &self,
        epoch: u64,
        revision: u64,
        user_id: String,
    ) -> Result<SessionState, AuthError> {
        validate_user(&user_id)?;
        let mut state = self.state.lock().map_err(|_| AuthError::storage())?;
        let current = self.sync_vault(&mut state)?;
        if state.epoch != epoch
            || state.revision != revision
            || state.user_id.as_ref().is_some_and(|id| id != &user_id)
        {
            return Err(AuthError::changed());
        }
        state.user_id = Some(user_id.clone());
        if let Some(cache) = state.cache.as_mut() {
            cache.snapshot.user_id = Some(user_id);
        }
        Ok(Self::public_state(&state, &current))
    }
    pub fn clear(
        &self,
        expected_epoch: u64,
        expected_revision: Option<u64>,
    ) -> Result<SessionState, AuthError> {
        let mut state = self.state.lock().map_err(|_| AuthError::storage())?;
        let current = self.sync_vault(&mut state)?;
        if state.epoch != expected_epoch
            || expected_revision.is_some_and(|revision| revision != state.revision)
        {
            return Err(AuthError::changed());
        }
        state.epoch += 1;
        state.cache = None;
        state.user_id = None;
        state.signed_out = true;
        self.vault
            .clear_refresh()
            .map_err(|_| AuthError::storage())?;
        state.observed_refresh = None;
        state.revision += 1;
        let _ = self.vault.clear_pending();
        let _ = current;
        Ok(Self::public_state(&state, &None))
    }
    /// Compatibility mutations still invalidate every native refresh capture.
    pub fn legacy_set(&self, value: &str) -> Result<(), AuthError> {
        if !valid_token(value) {
            return Err(AuthError::invalid());
        }
        let mut state = self.state.lock().map_err(|_| AuthError::storage())?;
        self.vault
            .write_refresh(value)
            .map_err(|_| AuthError::storage())?;
        state.epoch += 1;
        state.revision += 1;
        state.observed_refresh = Some(value.to_owned());
        state.cache = None;
        state.user_id = None;
        state.signed_out = false;
        let _ = self.vault.clear_pending();
        Ok(())
    }
    pub fn legacy_get(&self) -> Result<Option<String>, AuthError> {
        let mut state = self.state.lock().map_err(|_| AuthError::storage())?;
        self.sync_vault(&mut state)
    }
    pub fn legacy_clear(&self) -> Result<(), AuthError> {
        let epoch = self.snapshot()?.epoch;
        self.clear(epoch, None).map(|_| ())
    }
    pub fn notification_state(&self) -> Option<SessionState> {
        self.state
            .lock()
            .ok()
            .map(|state| Self::public_state(&state, &state.observed_refresh))
    }
    fn cache_session(
        &self,
        state: &mut State,
        session: &SessionTokens,
    ) -> Result<AccessSnapshot, AuthError> {
        let expiry = parse_time(&session.access_expires_at)?;
        let snapshot = AccessSnapshot {
            epoch: state.epoch,
            revision: state.revision,
            user_id: state.user_id.clone(),
            access_token: session.access_token.clone(),
            access_expires_at: session.access_expires_at.clone(),
            refresh_expires_at: session.refresh_expires_at.clone(),
        };
        state.cache = Some(Cache {
            snapshot: snapshot.clone(),
            utc_deadline: expiry.saturating_sub(EARLY_REFRESH_MS),
            monotonic_deadline: self.clock.monotonic_ms().saturating_add(14 * 60_000),
        });
        Ok(snapshot)
    }
    fn capture(
        &self,
        expected_epoch: Option<u64>,
        rejected: Option<&str>,
    ) -> Result<Result<AccessSnapshot, Capture>, AuthError> {
        let mut state = self.state.lock().map_err(|_| AuthError::storage())?;
        let current = self.sync_vault(&mut state)?;
        if expected_epoch.is_some_and(|epoch| epoch != state.epoch) {
            return Err(AuthError::changed());
        }
        let refresh = current
            .filter(|_| !state.signed_out)
            .ok_or_else(AuthError::unauthorized)?;
        if let Some(cache) = state.cache.as_ref() {
            if cache.utc_deadline > self.clock.utc_ms()
                && cache.monotonic_deadline > self.clock.monotonic_ms()
                && rejected != Some(cache.snapshot.access_token.as_str())
            {
                return Ok(Ok(cache.snapshot.clone()));
            }
        }
        Ok(Err(Capture {
            epoch: state.epoch,
            revision: state.revision,
            refresh,
            user_id: state.user_id.clone(),
        }))
    }
    fn check_capture(&self, state: &mut State, capture: &Capture) -> Result<(), AuthError> {
        let current = self.sync_vault(state)?;
        if state.epoch != capture.epoch
            || state.revision != capture.revision
            || current.as_deref() != Some(capture.refresh.as_str())
        {
            return Err(AuthError::changed());
        }
        Ok(())
    }
    pub async fn access(
        &self,
        api_base: String,
        expected_epoch: Option<u64>,
        rejected_access_token: Option<String>,
    ) -> Result<AccessSnapshot, AuthError> {
        if !API_BASES.contains(&api_base.as_str()) {
            return Err(AuthError::invalid());
        }
        let _gate = self.refresh_gate.lock().await;
        let capture = match self.capture(expected_epoch, rejected_access_token.as_deref())? {
            Ok(cached) => return Ok(cached),
            Err(capture) => capture,
        };
        let stamp = (capture.epoch, capture.revision);
        let started = AtomicBool::new(false);
        let recoverable = AtomicBool::new(false);
        let result = match tokio::time::timeout(
            Duration::from_secs(15),
            self.network_access(&api_base, capture, &started, &recoverable),
        )
        .await
        {
            Ok(result) => result,
            Err(_) if !started.load(Ordering::Relaxed) => Err(AuthError::unavailable()),
            Err(_) => Err(AuthError::uncertain(recoverable.load(Ordering::Relaxed))),
        };
        result.map_err(|mut error| {
            error.epoch = Some(stamp.0);
            error.revision = Some(stamp.1);
            error
        })
    }
    async fn network_access(
        &self,
        api_base: &str,
        capture: Capture,
        started: &AtomicBool,
        recoverable: &AtomicBool,
    ) -> Result<AccessSnapshot, AuthError> {
        let prior = {
            let mut state = self.state.lock().map_err(|_| AuthError::storage())?;
            self.check_capture(&mut state, &capture)?;
            match self
                .vault
                .read_pending()
                .map_err(|_| AuthError::storage())?
            {
                Some(old) if old.refresh_token == capture.refresh => Some(old),
                Some(_) => {
                    let _ = self.vault.clear_pending();
                    None
                }
                None => None,
            }
        };
        if prior
            .as_ref()
            .is_some_and(|old| matches!(old.operation, PendingOperation::LegacyNonReplayable))
        {
            // Even a capability upgrade cannot make an earlier legacy POST replayable.
            return Err(AuthError::uncertain(false));
        }
        // A fresh capability read precedes every possible POST/replay; old59 ignores unknown fields.
        let capabilities = self
            .transport
            .execute(HttpRequest {
                api_base: api_base.to_owned(),
                path: "/v1/auth/session-capabilities",
                body: None,
            })
            .await
            .map_err(|_| AuthError::unavailable())?;
        let window = recovery_capability(&capabilities)?;
        let pending = {
            let mut state = self.state.lock().map_err(|_| AuthError::storage())?;
            self.check_capture(&mut state, &capture)?;
            if let Some(old) = prior {
                let PendingOperation::RecoveryV1 {
                    attempt_id,
                    replay_window_seconds,
                } = &old.operation
                else {
                    return Err(AuthError::uncertain(false));
                };
                if old.schema != 1
                    || !API_BASES.contains(&old.api_base.as_str())
                    || !valid_attempt(attempt_id)
                    || *replay_window_seconds == 0
                    || *replay_window_seconds > 600
                    || self.clock.utc_ms() < old.created_at_ms
                    || self.clock.utc_ms()
                        >= old
                            .created_at_ms
                            .saturating_add(replay_window_seconds * 1_000)
                {
                    return Err(AuthError::uncertain(false));
                }
                // Both exact origins are the existing HA trust group and share the recovery DB.
                // A legacy/rolled-back node must never receive this pending POST.
                if window.is_none() {
                    return Err(AuthError::uncertain(true));
                }
                old
            } else {
                let operation = if let Some(window) = window {
                    let attempt_id = self.ids.next().map_err(|_| AuthError::storage())?;
                    if !valid_attempt(&attempt_id) {
                        return Err(AuthError::storage());
                    }
                    PendingOperation::RecoveryV1 {
                        attempt_id,
                        replay_window_seconds: window,
                    }
                } else {
                    PendingOperation::LegacyNonReplayable
                };
                let pending = PendingRefresh {
                    schema: 1,
                    refresh_token: capture.refresh.clone(),
                    api_base: api_base.to_owned(),
                    created_at_ms: self.clock.utc_ms(),
                    operation,
                };
                self.vault
                    .write_pending(&pending)
                    .map_err(|_| AuthError::storage())?;
                pending
            }
        };
        let replayable = matches!(pending.operation, PendingOperation::RecoveryV1 { .. });
        recoverable.store(replayable, Ordering::Relaxed);
        let mut body = json!({ "refreshToken": capture.refresh });
        if let PendingOperation::RecoveryV1 { attempt_id, .. } = &pending.operation {
            body["refreshAttemptId"] = Value::String(attempt_id.clone());
        }
        started.store(true, Ordering::Relaxed);
        let response = self
            .transport
            .execute(HttpRequest {
                api_base: api_base.to_owned(),
                path: "/v1/auth/refresh",
                body: Some(body),
            })
            .await
            .map_err(|_| AuthError::uncertain(replayable))?;
        let mut state = self.state.lock().map_err(|_| AuthError::storage())?;
        self.check_capture(&mut state, &capture)?;
        let invalid_session = response.status == 401
            && response.body.len() <= MAX_BODY
            && serde_json::from_slice::<Value>(&response.body)
                .ok()
                .and_then(|body| {
                    body.get("code")
                        .and_then(Value::as_str)
                        .map(|code| code == "INVALID_SESSION")
                })
                .unwrap_or(false);
        if invalid_session {
            state.epoch += 1;
            state.cache = None;
            state.user_id = None;
            state.signed_out = true;
            self.vault
                .clear_refresh()
                .map_err(|_| AuthError::storage())?;
            state.observed_refresh = None;
            state.revision += 1;
            let _ = self.vault.clear_pending();
            return Err(AuthError::unauthorized());
        }
        if response.status != 200 || response.body.len() > MAX_BODY {
            return Err(AuthError::uncertain(replayable));
        }
        let session: SessionTokens = serde_json::from_slice::<RefreshReply>(&response.body)
            .map_err(|_| AuthError::uncertain(replayable))?
            .session;
        validate_tokens(&session).map_err(|_| AuthError::uncertain(replayable))?;
        self.vault
            .write_refresh(&session.refresh_token)
            .map_err(|_| {
                let mut error = AuthError::storage();
                error.retryable = replayable;
                error
            })?;
        state.observed_refresh = Some(session.refresh_token.clone());
        state.revision += 1;
        state.signed_out = false;
        state.user_id = capture.user_id;
        let _ = self.vault.clear_pending();
        self.cache_session(&mut state, &session)
    }
}
#[derive(Deserialize)]
struct RefreshReply {
    session: SessionTokens,
}
fn valid_token(value: &str) -> bool {
    (32..=256).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}
fn valid_attempt(value: &str) -> bool {
    value.len() == 43 && valid_token(value) && b"AEIMQUYcgkosw048".contains(&value.as_bytes()[42])
}
fn validate_user(value: &str) -> Result<(), AuthError> {
    if value.is_empty()
        || value.len() > 128
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        Err(AuthError::invalid())
    } else {
        Ok(())
    }
}
fn parse_time(value: &str) -> Result<u64, AuthError> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .and_then(|time| u64::try_from(time.timestamp_millis()).ok())
        .ok_or_else(AuthError::invalid)
}
fn validate_tokens(session: &SessionTokens) -> Result<(), AuthError> {
    if !valid_token(&session.access_token)
        || !valid_token(&session.refresh_token)
        || parse_time(&session.refresh_expires_at)? < parse_time(&session.access_expires_at)?
    {
        return Err(AuthError::invalid());
    }
    Ok(())
}
fn recovery_capability(reply: &HttpReply) -> Result<Option<u64>, AuthError> {
    if reply.status == 404 {
        return Ok(None);
    }
    if reply.status != 200 || reply.body.len() > MAX_BODY {
        return Err(AuthError::unavailable());
    }
    let value: Value = serde_json::from_slice(&reply.body).map_err(|_| AuthError::unavailable())?;
    let recovery = value
        .get("refreshRecovery")
        .ok_or_else(AuthError::unavailable)?;
    let window = recovery
        .get("replayWindowSeconds")
        .and_then(Value::as_u64)
        .filter(|seconds| (1..=600).contains(seconds))
        .ok_or_else(AuthError::unavailable)?;
    if recovery.get("version").and_then(Value::as_u64) != Some(1)
        || recovery.get("attemptIdEncoding").and_then(Value::as_str) != Some("base64url-32")
    {
        return Err(AuthError::unavailable());
    }
    Ok(Some(window))
}

pub struct NativeHttp {
    client: reqwest::Client,
}
impl NativeHttp {
    pub fn new() -> Result<Self, AuthError> {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(15))
            .build()
            .map(|client| Self { client })
            .map_err(|_| AuthError::unavailable())
    }
}
impl Transport for NativeHttp {
    fn execute<'a>(
        &'a self,
        request: HttpRequest,
    ) -> Pin<Box<dyn Future<Output = Result<HttpReply, ()>> + Send + 'a>> {
        Box::pin(async move {
            if !API_BASES.contains(&request.api_base.as_str())
                || !["/v1/auth/session-capabilities", "/v1/auth/refresh"].contains(&request.path)
            {
                return Err(());
            }
            let url = format!("{}{}", request.api_base, request.path);
            let builder = if let Some(body) = request.body {
                self.client.post(url).json(&body)
            } else {
                self.client.get(url).header("Cache-Control", "no-store")
            };
            let response = builder.send().await.map_err(|_| ())?;
            let status = response.status().as_u16();
            if response
                .content_length()
                .is_some_and(|length| length > MAX_BODY as u64)
            {
                return Err(());
            }
            let mut chunks = response.bytes_stream();
            let mut body = Vec::new();
            while let Some(chunk) = chunks.next().await {
                let chunk = chunk.map_err(|_| ())?;
                if body.len() + chunk.len() > MAX_BODY {
                    return Err(());
                }
                body.extend_from_slice(&chunk);
            }
            Ok(HttpReply { status, body })
        })
    }
}

#[cfg(test)]
#[path = "native_auth_tests.rs"]
mod tests;
