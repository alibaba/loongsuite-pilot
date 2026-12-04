//! Local stand-in for `src/inputs/base` hook and session readers.
//!
//! `crate::inputs::base` was not present while these inputs were ported. The
//! offset rules, partial-line checkpoint, and canonical hook transform match
//! `base-hook-input.ts`, `base-session-input.ts`, `hook-record-transform.ts`,
//! and `canonical-hook-record.ts`. Workspace-policy filtering and
//! `input-runtime-delta` emission stay with the base port.

use std::collections::{BTreeMap, VecDeque};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use regex::Regex;
use serde_json::{Map, Value};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::sync::Notify;

use crate::checkpoints::{InputState, InputStatePatch, StateStore};
use crate::normalization::{
    build_shared_hook_activity_entry, build_standard_with_canonical_payloads,
    enrich_canonical_entry_with_git, is_canonical_payload_key, is_reserved_key,
    normalize_event_name,
};
use crate::types::{AgentActivityEntry, ClientType, CollectionMethod};
use crate::utils::{
    create_logger, ensure_dir, get_today_date_string, resolve_home, resolve_poll_interval_ms,
    BoundLogger, DEFAULT_POLL_INTERVAL_MS,
};

pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;
pub type TransformFn = Arc<
    dyn Fn(Map<String, Value>) -> BoxFuture<Result<Option<AgentActivityEntry>, String>>
        + Send
        + Sync,
>;
pub type LineFn = Arc<
    dyn Fn(Map<String, Value>, String) -> BoxFuture<Result<Option<AgentActivityEntry>, String>>
        + Send
        + Sync,
>;
type Listener = Arc<dyn Fn(&[AgentActivityEntry]) + Send + Sync>;
type CollectFn = Arc<dyn Fn() -> BoxFuture<Result<Vec<AgentActivityEntry>, String>> + Send + Sync>;
type HookFn = Arc<dyn Fn() -> BoxFuture<()> + Send + Sync>;

const OFFSET_MAP_EXTRA_KEY: &str = "hookLogOffsets";
const RECENT_LOG_FILE_LIMIT: usize = 3;
const OWNERSHIP_WARN_CAP: usize = 512;

static HOOK_DATE_FILE: std::sync::LazyLock<Regex> =
    std::sync::LazyLock::new(|| Regex::new(r"^\d{4}-\d{2}-\d{2}\.jsonl$").expect("hook date file"));
static SENSITIVE_FIELD_NAME: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
    Regex::new(
        r"(?i)(^|[_.-])(TOKEN|SECRET|PASSWORD|CREDENTIAL|COOKIE)([_.-]|$)|^(API_KEY|API_HEADER)$",
    )
    .expect("sensitive field")
});

const CANONICAL_PREFIXES: &[&str] = &[
    "agent.",
    "error.",
    "gen_ai.",
    "git.",
    "host.",
    "service.",
    "workspace.",
];
const CANONICAL_KEYS: &[&str] = &[
    "event.id",
    "event.name",
    "observed_time_unix_nano",
    "parent_span_id",
    "span_id",
    "time_unix_nano",
    "resourceAttributes",
    "tool.result.status",
    "trace_id",
    "user.id",
    "user.name",
    "user.email",
];
const MAX_CUSTOM_FIELD_VALUE_LENGTH: usize = 512;

/// Options shared by hook JSONL inputs. `state_store` is required.
#[derive(Clone)]
pub struct HookInputOptions {
    pub state_store: Arc<StateStore>,
    pub log_dir: Option<String>,
    pub log_prefix: Option<String>,
    pub poll_interval_ms: Option<u64>,
}

pub struct HookInputProfile<'a> {
    pub logger_name: &'static str,
    pub id: &'static str,
    pub agent_type: ClientType,
    pub default_dir: &'a str,
    pub default_prefix: &'a str,
    pub git_namespace: &'static str,
    pub cold_start_keep_last_turn_only: bool,
}

pub struct HookJsonlConfig {
    pub logger_name: &'static str,
    pub id: &'static str,
    pub agent_type: ClientType,
    pub log_dir: String,
    pub log_prefix: String,
    pub poll_interval_ms: u64,
    pub state_store: Arc<StateStore>,
    pub cold_start_keep_last_turn_only: bool,
    pub private_log_dir: bool,
    pub cursor_first_run_guard: bool,
    pub transform: TransformFn,
}

pub struct HookJsonlInput {
    inner: Arc<HookInner>,
    poll: PollLoop,
}

struct HookInner {
    id: &'static str,
    agent_type: ClientType,
    log_dir: String,
    log_prefix: String,
    state_store: Arc<StateStore>,
    logger: BoundLogger,
    cold_start_keep_last_turn_only: bool,
    private_log_dir: bool,
    cursor_first_run_guard: bool,
    transform: TransformFn,
    history_replay: Option<Mutex<HookReplay>>,
    pending_line: Mutex<Option<PendingHookLine>>,
    deferred_cursor: std::sync::OnceLock<Arc<crate::hook_process::cursor::DeferredCursor>>,
    record_delivery: std::sync::OnceLock<HookRecordDelivery>,
}

struct HookRecordDelivery {
    journal: Arc<crate::sdk::session_delivery::SessionDelivery>,
    strip_content: bool,
}

impl HookJsonlInput {
    /// Host the existing parser inside the SDK's transactional input lifecycle.
    /// The SDK supplies an explicit source directory and does not create it.
    pub(crate) fn sdk_hosted(&self) -> Arc<crate::inputs::base::HostedInput<SdkHookBody>> {
        crate::inputs::base::HostedInput::new(
            SdkHookBody {
                inner: Arc::clone(&self.inner),
            },
            "SdkHookInput",
            Arc::clone(&self.inner.state_store),
            Some(self.poll.interval_ms()),
        )
    }

    pub(crate) fn set_cursor_root(&self, root: PathBuf, transcript_root: Option<PathBuf>) {
        self.inner.set_cursor_root(root, transcript_root);
    }

    pub fn runtime_info(&self) -> crate::inputs::base::InputRuntimeInfo {
        crate::inputs::base::InputRuntimeInfo {
            poll_interval_ms: self.poll.interval_ms(),
            source_paths: vec![self.inner.log_dir.clone()],
        }
    }

    pub fn new(config: HookJsonlConfig) -> Self {
        let logger = create_logger(config.logger_name);
        let poll = PollLoop::with_source(
            config.poll_interval_ms,
            logger.clone(),
            Arc::clone(&config.state_store),
            (config.id == "openclaw-plugin-log").then_some(config.id),
        );
        let inner = Arc::new(HookInner {
            id: config.id,
            agent_type: config.agent_type,
            log_dir: config.log_dir,
            log_prefix: config.log_prefix,
            state_store: config.state_store,
            logger,
            cold_start_keep_last_turn_only: config.cold_start_keep_last_turn_only,
            private_log_dir: config.private_log_dir,
            cursor_first_run_guard: config.cursor_first_run_guard,
            transform: config.transform,
            history_replay: matches!(config.id, "opencode-log" | "pi-coding-agent-log")
                .then(|| Mutex::new(HookReplay::new())),
            pending_line: Mutex::new(None),
            deferred_cursor: std::sync::OnceLock::new(),
            record_delivery: std::sync::OnceLock::new(),
        });
        Self { inner, poll }
    }

    pub fn shared(profile: HookInputProfile<'_>, opts: HookInputOptions) -> Self {
        let HookInputProfile {
            logger_name,
            id,
            agent_type,
            default_dir,
            default_prefix,
            git_namespace,
            cold_start_keep_last_turn_only,
        } = profile;
        Self::new(HookJsonlConfig {
            logger_name,
            id,
            agent_type,
            log_dir: opts.log_dir.unwrap_or_else(|| resolve_home(default_dir)),
            log_prefix: opts
                .log_prefix
                .unwrap_or_else(|| default_prefix.to_string()),
            poll_interval_ms: resolve_poll_interval_ms(
                opts.poll_interval_ms,
                DEFAULT_POLL_INTERVAL_MS,
            ),
            state_store: opts.state_store,
            cold_start_keep_last_turn_only,
            private_log_dir: false,
            cursor_first_run_guard: false,
            transform: shared_hook_transform(agent_type, git_namespace),
        })
    }

    pub fn id(&self) -> &'static str {
        self.inner.id
    }

    pub fn agent_type(&self) -> ClientType {
        self.inner.agent_type
    }

    pub fn collection_method(&self) -> CollectionMethod {
        CollectionMethod::HookJsonl
    }

    pub fn log_dir(&self) -> &str {
        &self.inner.log_dir
    }

    pub fn log_prefix(&self) -> &str {
        &self.inner.log_prefix
    }

    pub fn state_store(&self) -> &Arc<StateStore> {
        &self.inner.state_store
    }

    pub fn running(&self) -> bool {
        self.poll.running()
    }

    pub fn on_entries<F>(&self, listener: F)
    where
        F: Fn(&[AgentActivityEntry]) + Send + Sync + 'static,
    {
        self.poll.on_entries(listener);
    }

    pub async fn start(&self) {
        let inner = Arc::clone(&self.inner);
        let inner_collect = Arc::clone(&self.inner);
        self.poll
            .start(
                box_hook(move || {
                    let inner = Arc::clone(&inner);
                    async move { inner.on_start().await }
                }),
                box_collect(move || {
                    let inner = Arc::clone(&inner_collect);
                    async move { inner.collect().await }
                }),
                box_hook(|| async {}),
            )
            .await;
    }

    pub async fn stop(&self) {
        self.poll.stop().await;
    }

    pub async fn collect_entries(&self) -> Result<Vec<AgentActivityEntry>, String> {
        self.inner.collect().await
    }
}

pub(crate) struct SdkHookBody {
    inner: Arc<HookInner>,
}

impl SdkHookBody {
    pub(crate) fn set_record_delivery(
        &self,
        journal: Arc<crate::sdk::session_delivery::SessionDelivery>,
        strip_content: bool,
    ) {
        let _ = self.inner.record_delivery.set(HookRecordDelivery {
            journal,
            strip_content,
        });
    }

    pub(crate) fn set_embedded_cursor_root(&self, root: PathBuf, transcript_root: Option<PathBuf>) {
        let worker =
            crate::hook_process::cursor::DeferredCursor::new(root, transcript_root).embedded();
        let _ = self.inner.deferred_cursor.set(Arc::new(worker));
    }

    pub(crate) fn set_cursor_root(&self, root: PathBuf, transcript_root: Option<PathBuf>) {
        self.inner.set_cursor_root(root, transcript_root);
    }
}

#[async_trait::async_trait]
impl crate::inputs::base::InputBody for SdkHookBody {
    fn checkpoint_namespaces(&self) -> Option<Vec<String>> {
        Some(vec![self.inner.id.into()])
    }

    fn id(&self) -> &str {
        self.inner.id
    }

    fn agent_type(&self) -> ClientType {
        self.inner.agent_type
    }

    fn collection_method(&self) -> CollectionMethod {
        CollectionMethod::HookJsonl
    }

    async fn on_start(&self, _: &crate::inputs::base::InputRuntime) -> anyhow::Result<()> {
        crate::utils::source_access::check(&self.inner.log_dir)?;
        *self.inner.pending_line.lock().expect("pending Hook line") = None;
        if let Some(replay) = &self.inner.history_replay {
            *replay.lock().expect("hook replay") = HookReplay::new();
        }
        Ok(())
    }

    async fn collect(
        &self,
        _: &crate::inputs::base::InputRuntime,
    ) -> anyhow::Result<Vec<AgentActivityEntry>> {
        crate::utils::source_access::check(&self.inner.log_dir)?;
        let mut entries = self.inner.collect().await.map_err(anyhow::Error::msg)?;
        if let Some(delivery) = self.inner.record_delivery.get() {
            delivery.journal.mark_entries(&mut entries)?;
        }
        Ok(entries)
    }
}

impl HookInner {
    fn set_cursor_root(&self, root: PathBuf, transcript_root: Option<PathBuf>) {
        let worker = Arc::new(crate::hook_process::cursor::DeferredCursor::new(
            root,
            transcript_root,
        ));
        let _ = self.deferred_cursor.set(worker);
    }

    async fn on_start(&self) {
        if let Some(replay) = &self.history_replay {
            *replay.lock().expect("hook replay") = HookReplay::new();
        }
        if self.private_log_dir {
            ensure_private_dir(&self.log_dir).await;
        } else {
            ensure_dir(&self.log_dir).await;
        }
    }

    async fn collect(&self) -> Result<Vec<AgentActivityEntry>, String> {
        if self.cursor_first_run_guard {
            cursor_first_run_guard(self).await;
        }
        if let Some(worker) = self.deferred_cursor.get() {
            let worker = Arc::clone(worker);
            if let Err(error) = tokio::task::spawn_blocking(move || worker.collect())
                .await
                .map_err(|error| error.to_string())?
            {
                self.logger.warn(
                    &format!("Cursor deferred assembly will retry: {error}"),
                    None,
                );
            }
        }
        collect_hook_files(self).await
    }
}

pub fn shared_hook_transform(agent_type: ClientType, git_namespace: &'static str) -> TransformFn {
    Arc::new(move |record| {
        Box::pin(async move { transform_hook_record(&record, agent_type, git_namespace).await })
            as BoxFuture<_>
    })
}

pub async fn ensure_private_dir(path: &str) {
    let _ = tokio::fs::create_dir_all(path).await;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700));
    }
}

/// `dataDir || LOONGSUITE_PILOT_DATA_DIR || ~/.loongsuite-pilot`, then `logs/<name>`.
pub fn resolve_pilot_log_dir(data_dir: Option<&str>, log_name: &str) -> String {
    let base = match data_dir.map(str::trim).filter(|value| !value.is_empty()) {
        Some(dir) => resolve_home(dir),
        None => match std::env::var("LOONGSUITE_PILOT_DATA_DIR") {
            Ok(value) if !value.trim().is_empty() => resolve_home(value.trim()),
            _ => resolve_home("~/.loongsuite-pilot"),
        },
    };
    Path::new(&base)
        .join("logs")
        .join(log_name)
        .to_string_lossy()
        .to_string()
}

pub(crate) fn box_hook<F, Fut>(function: F) -> HookFn
where
    F: Fn() -> Fut + Send + Sync + 'static,
    Fut: Future<Output = ()> + Send + 'static,
{
    Arc::new(move || Box::pin(function()) as BoxFuture<()>)
}

pub(crate) fn box_collect<F, Fut>(function: F) -> CollectFn
where
    F: Fn() -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<Vec<AgentActivityEntry>, String>> + Send + 'static,
{
    Arc::new(move || Box::pin(function()) as BoxFuture<_>)
}

struct PollInner {
    poll: Duration,
    journal_source: Option<&'static str>,
    logger: BoundLogger,
    state_store: Arc<StateStore>,
    running: AtomicBool,
    listeners: Mutex<Vec<Listener>>,
    cycle: tokio::sync::Mutex<()>,
    timer: Mutex<Option<tokio::task::JoinHandle<()>>>,
    shutdown: Notify,
    on_stop: Mutex<Option<HookFn>>,
    collect: Mutex<Option<CollectFn>>,
}

#[derive(Clone)]
pub struct PollLoop {
    inner: Arc<PollInner>,
}

impl PollLoop {
    pub fn interval_ms(&self) -> u64 {
        self.inner.poll.as_millis() as u64
    }

    pub fn new(poll_interval_ms: u64, logger: BoundLogger, state_store: Arc<StateStore>) -> Self {
        Self::with_source(poll_interval_ms, logger, state_store, None)
    }

    fn with_source(
        poll_interval_ms: u64,
        logger: BoundLogger,
        state_store: Arc<StateStore>,
        journal_source: Option<&'static str>,
    ) -> Self {
        Self {
            inner: Arc::new(PollInner {
                poll: Duration::from_millis(poll_interval_ms),
                journal_source,
                logger,
                state_store,
                running: AtomicBool::new(false),
                listeners: Mutex::new(Vec::new()),
                cycle: tokio::sync::Mutex::new(()),
                timer: Mutex::new(None),
                shutdown: Notify::new(),
                on_stop: Mutex::new(None),
                collect: Mutex::new(None),
            }),
        }
    }

    pub fn running(&self) -> bool {
        self.inner.running.load(Ordering::SeqCst)
    }

    pub fn on_entries<F>(&self, listener: F)
    where
        F: Fn(&[AgentActivityEntry]) + Send + Sync + 'static,
    {
        self.inner
            .listeners
            .lock()
            .expect("entry listeners")
            .push(Arc::new(listener));
    }

    pub async fn start(&self, on_start: HookFn, collect: CollectFn, on_stop: HookFn) {
        if self.inner.running.swap(true, Ordering::SeqCst) {
            return;
        }
        *self.inner.on_stop.lock().expect("on_stop") = Some(on_stop);
        *self.inner.collect.lock().expect("collect") = Some(collect);
        self.inner.logger.info("starting", None);
        on_start().await;
        if !self.running() {
            self.finish_stop().await;
            return;
        }
        self.run_cycle().await;
        if !self.running() {
            self.finish_stop().await;
            return;
        }
        let inner = Arc::clone(&self.inner);
        let handle = tokio::spawn(async move { inner.timer_loop().await });
        *self.inner.timer.lock().expect("timer") = Some(handle);
    }

    pub async fn stop(&self) {
        if !self.inner.running.swap(false, Ordering::SeqCst) {
            return;
        }
        self.inner.shutdown.notify_waiters();
        let _guard = self.inner.cycle.lock().await;
        drop(_guard);
        if let Some(handle) = self.inner.timer.lock().expect("timer").take() {
            handle.abort();
        }
        self.finish_stop().await;
    }

    pub fn request_collection(&self) {
        if !self.running() {
            return;
        }
        let inner = Arc::clone(&self.inner);
        tokio::spawn(async move { inner.run_cycle().await });
    }

    async fn finish_stop(&self) {
        let on_stop = self.inner.on_stop.lock().expect("on_stop").take();
        if let Some(on_stop) = on_stop {
            on_stop().await;
            self.inner.logger.info("stopped", None);
        }
    }

    async fn run_cycle(&self) {
        self.inner.run_cycle().await;
    }
}

impl PollInner {
    async fn timer_loop(self: Arc<Self>) {
        loop {
            if !self.running.load(Ordering::SeqCst) {
                break;
            }
            tokio::select! {
                _ = tokio::time::sleep(self.poll) => {}
                _ = self.shutdown.notified() => break,
            }
            if !self.running.load(Ordering::SeqCst) {
                break;
            }
            self.run_cycle().await;
        }
    }

    async fn run_cycle(&self) {
        let _guard = self.cycle.lock().await;
        if !self.running.load(Ordering::SeqCst) {
            return;
        }
        let collect = self.collect.lock().expect("collect").clone();
        let Some(collect) = collect else {
            return;
        };
        let stopping = self.shutdown.notified();
        tokio::pin!(stopping);
        stopping.as_mut().enable();
        if !self.running.load(Ordering::SeqCst)
            || self
                .journal_source
                .is_some_and(|id| self.state_store.save_failed_for(id))
        {
            return;
        }
        let hold = self
            .journal_source
            .map(|id| self.state_store.begin_collect(Some(vec![id.into()])));
        match collect().await {
            Ok(entries) => {
                if !entries.is_empty() {
                    self.emit(&entries);
                    self.logger.debug(
                        "cycle produced entries",
                        Some(&string_meta(&[("count", entries.len().to_string())])),
                    );
                }
                let result = if let Some(hold) = hold {
                    hold.finish(Ok(()));
                    tokio::select! {
                        _ = stopping => return,
                        result = self.state_store.save_for(self.journal_source.expect("scoped collection")) => result,
                    }
                } else {
                    self.state_store.save().await
                };
                if let Err(err) = result {
                    self.logger.error(
                        "collection cycle failed",
                        Some(&string_meta(&[("error", err.to_string())])),
                    );
                }
            }
            Err(err) => {
                if let Some(hold) = hold {
                    hold.finish(Err(err.clone()));
                }
                self.logger.error(
                    "collection cycle failed",
                    Some(&string_meta(&[("error", err)])),
                );
            }
        }
    }

    fn emit(&self, entries: &[AgentActivityEntry]) {
        let listeners = self.listeners.lock().expect("listeners").clone();
        for listener in listeners {
            listener(entries);
        }
    }
}

async fn cursor_first_run_guard(inner: &HookInner) {
    let state = inner.state_store.get(inner.id);
    if has_last_file(&state) {
        return;
    }
    let today = get_today_date_string();
    let log_file_name = format!("{}-{today}.jsonl", inner.log_prefix);
    let log_file = Path::new(&inner.log_dir).join(&log_file_name);
    let metadata = if crate::utils::source_access::current().is_some() {
        match crate::utils::source_access::open_async(&log_file).await {
            Ok(file) => file.metadata().await,
            Err(error) => Err(error),
        }
    } else {
        tokio::fs::metadata(&log_file).await
    };
    match metadata {
        Ok(meta) if meta.len() > 0 => {
            inner.state_store.update(
                inner.id,
                InputStatePatch {
                    last_file: Some(log_file_name.clone()),
                    last_offset: Some(meta.len() as f64),
                    ..InputStatePatch::default()
                },
            );
            inner.logger.info(
                "first-run guard: skipping existing history",
                Some(&string_meta(&[
                    ("file", log_file_name),
                    ("skippedBytes", meta.len().to_string()),
                ])),
            );
        }
        Ok(_) | Err(_) => {
            inner.state_store.update(
                inner.id,
                InputStatePatch {
                    last_file: Some(log_file_name),
                    last_offset: Some(0.0),
                    ..InputStatePatch::default()
                },
            );
        }
    }
}

const MAX_HOOK_RECORD_BYTES: u64 = 32 * 1024 * 1024;
const REPLAY_BURST_BYTES: u64 = 1024 * 1024;

struct HookReplay {
    bytes_per_minute: u64,
    max_record_bytes: u64,
    credit: f64,
    updated: Instant,
    startup_files: Option<std::collections::HashSet<String>>,
    frontiers: BTreeMap<String, (String, u64)>,
}

impl HookReplay {
    fn new() -> Self {
        let bytes_per_minute = hook_limit(
            "LOONGSUITE_PILOT_HOOK_HISTORY_BYTES_PER_MINUTE",
            0..=1024 * 1024 * 1024,
            4 * 1024 * 1024,
        );
        Self {
            bytes_per_minute,
            max_record_bytes: hook_limit(
                "LOONGSUITE_PILOT_HOOK_MAX_RECORD_BYTES",
                1024 * 1024..=256 * 1024 * 1024,
                MAX_HOOK_RECORD_BYTES,
            ),
            credit: bytes_per_minute.min(REPLAY_BURST_BYTES) as f64,
            updated: Instant::now(),
            startup_files: None,
            frontiers: BTreeMap::new(),
        }
    }

    fn begin(&mut self, names: &[String]) {
        let live: std::collections::HashSet<&str> = names.iter().map(String::as_str).collect();
        self.frontiers
            .retain(|name, _| live.contains(name.as_str()));
        self.startup_files
            .get_or_insert_with(|| names.iter().cloned().collect())
            .retain(|name| live.contains(name.as_str()));
    }

    fn historical(
        &mut self,
        name: &str,
        identity: &str,
        older_day: bool,
        size: u64,
        offset: u64,
    ) -> bool {
        let startup = self
            .startup_files
            .as_mut()
            .is_some_and(|files| files.remove(name));
        let frontier = self.frontiers.entry(name.to_owned()).or_default();
        if frontier.0 != identity {
            *frontier = (
                identity.to_owned(),
                if startup || older_day { size } else { 0 },
            );
        }
        offset < frontier.1
    }

    fn available(&mut self) -> u64 {
        let now = Instant::now();
        self.credit = (self.credit
            + now.duration_since(self.updated).as_secs_f64() * self.bytes_per_minute as f64 / 60.0)
            .min(REPLAY_BURST_BYTES as f64);
        self.updated = now;
        self.credit.max(0.0) as u64
    }
}

fn hook_limit(name: &str, range: std::ops::RangeInclusive<u64>, default: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|raw| raw.trim().parse().ok())
        .filter(|value| range.contains(value))
        .unwrap_or(default)
}

struct HookWork {
    records: usize,
    deadline: Option<Duration>,
}

struct HookEntryBudget {
    capacity: usize,
    remaining: usize,
}

impl HookEntryBudget {
    fn reserve(&mut self, bytes: usize) -> bool {
        if bytes > self.remaining && self.remaining != self.capacity {
            return false;
        }
        // A single oversized entry must reach workspace filtering before the
        // SDK decides whether it can be delivered or must retain the cursor.
        self.remaining = self.remaining.saturating_sub(bytes);
        true
    }
}

impl HookWork {
    fn can_process(&self) -> bool {
        self.records < 256
            && (self.records == 0
                || self
                    .deadline
                    .zip(process_work_time())
                    .is_none_or(|(limit, now)| now < limit))
    }
}

#[cfg(unix)]
fn process_work_time() -> Option<Duration> {
    let mut usage = std::mem::MaybeUninit::<libc::rusage>::uninit();
    // SAFETY: getrusage initializes the provided rusage on success.
    if unsafe { libc::getrusage(libc::RUSAGE_SELF, usage.as_mut_ptr()) } != 0 {
        return None;
    }
    let usage = unsafe { usage.assume_init() };
    let elapsed = |time: libc::timeval| {
        Duration::from_secs(time.tv_sec as u64) + Duration::from_micros(time.tv_usec as u64)
    };
    Some(elapsed(usage.ru_utime) + elapsed(usage.ru_stime))
}

#[cfg(windows)]
fn process_work_time() -> Option<Duration> {
    use windows_sys::Win32::Foundation::FILETIME;
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};
    let mut creation = FILETIME {
        dwLowDateTime: 0,
        dwHighDateTime: 0,
    };
    let mut exit = creation;
    let mut kernel = creation;
    let mut user = creation;
    // SAFETY: the pseudo-handle needs no close and each output is a FILETIME.
    if unsafe {
        GetProcessTimes(
            GetCurrentProcess(),
            &mut creation,
            &mut exit,
            &mut kernel,
            &mut user,
        )
    } == 0
    {
        return None;
    }
    let nanos = |time: FILETIME| {
        ((u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime)).saturating_mul(100)
    };
    Some(Duration::from_nanos(
        nanos(kernel).saturating_add(nanos(user)),
    ))
}

async fn collect_hook_files(inner: &HookInner) -> Result<Vec<AgentActivityEntry>, String> {
    let today = get_today_date_string();
    let state = inner.state_store.get(inner.id);
    let cold_start = !has_last_file(&state);
    let file_names = list_hook_log_files(&inner.log_dir, &inner.log_prefix).await;
    let mut work = inner.history_replay.as_ref().map(|budget| {
        budget.lock().expect("hook replay").begin(&file_names);
        HookWork {
            records: 0,
            deadline: process_work_time().map(|now| now + Duration::from_millis(50)),
        }
    });
    if file_names.is_empty() {
        return Ok(Vec::new());
    }
    let persisted = persisted_offset_map(&state);
    let should_persist = persisted.is_none();
    let mut offsets = match &persisted {
        Some(map) => map.clone(),
        None => {
            seed_offset_map(
                &inner.log_dir,
                &inner.log_prefix,
                &file_names,
                &state,
                &today,
            )
            .await
        }
    };
    let rotated = work.is_some() || inner.id == "openclaw-plugin-log";
    let scoped = crate::utils::source_access::current().is_some();
    let bounded = rotated || scoped;
    let candidates = if rotated {
        file_names.clone()
    } else {
        candidate_file_names(&inner.log_prefix, &file_names, state.last_file(), &today)
    };
    let mut entries = Vec::new();
    let previous = state.extra().unwrap_or(Value::Null);
    let mut identities = previous["hookLogIdentities"]
        .as_object()
        .cloned()
        .unwrap_or_default();
    let next = if work.is_some() && !scoped {
        0
    } else {
        previous["hookLogSweepNext"]
            .as_str()
            .and_then(|next| candidates.iter().position(|name| name == next))
            .unwrap_or(0)
    };
    let mut resume = None;
    let mut remaining = if scoped {
        crate::utils::source_access::read_limit(crate::utils::raw_source::CYCLE_BYTES as usize)
            as u64
    } else if rotated {
        crate::utils::raw_source::CYCLE_BYTES
    } else {
        u64::MAX
    };
    let file_limit = crate::utils::source_access::file_limit(usize::MAX);
    let mut entry_budget =
        crate::utils::source_access::entry_buffer_limit().map(|capacity| HookEntryBudget {
            capacity,
            remaining: capacity,
        });
    for (index, name) in candidates
        .iter()
        .cycle()
        .skip(next)
        .take(candidates.len())
        .enumerate()
    {
        if remaining == 0 || index >= file_limit {
            resume = Some(name.clone());
            break;
        }
        let path = Path::new(&inner.log_dir).join(name);
        let start = offsets.get(name).copied().unwrap_or(0);
        let file = collect_hook_file(
            inner,
            &path,
            start,
            identities.get(name).and_then(Value::as_str),
            remaining,
            work.as_mut(),
            entry_budget.as_mut(),
        )
        .await?;
        if let (Some(delivery), Some(identity)) = (inner.record_delivery.get(), &file.identity) {
            delivery
                .journal
                .mark_hook_file(name, identity, file.boundaries, || HookPrefix {
                    log_dir: inner.log_dir.clone(),
                    log_prefix: inner.log_prefix.clone(),
                    last_file: state
                        .last_file()
                        .filter(|last| candidates.iter().any(|candidate| candidate == last))
                        .unwrap_or_else(|| candidates.last().expect("current Hook file"))
                        .to_owned(),
                    offsets: offsets
                        .iter()
                        .map(|(file, offset)| (file.clone(), Value::from(*offset)))
                        .collect(),
                    identities: identities.clone(),
                });
        }
        offsets.insert(name.clone(), file.offset);
        if bounded {
            remaining = remaining.saturating_sub(file.bytes);
            if let Some(identity) = file.identity {
                identities.insert(name.clone(), identity.into());
            }
        }
        entries.extend(file.entries);
        if file.continues_line {
            resume = Some(name.clone());
            break;
        }
        if file.deferred_for_memory {
            resume = Some(name.clone());
            break;
        }
        if work.is_some() && file.offset < file.size && !file.closed_partial_tail {
            if scoped {
                resume = Some(name.clone());
            }
            break;
        }
    }
    let live: std::collections::HashSet<&str> = file_names.iter().map(String::as_str).collect();
    let mut pruned = Map::new();
    for (name, offset) in &offsets {
        if live.contains(name.as_str()) {
            pruned.insert(name.clone(), Value::Number((*offset).into()));
        }
    }
    let newest = candidates.last().cloned();
    if let Some(newest) = newest {
        let newest_offset = offsets.get(&newest).copied().unwrap_or(0);
        let last_changed = state.last_file() != Some(newest.as_str())
            || state
                .last_offset()
                .map(|value| value != newest_offset as f64)
                .unwrap_or(true);
        identities.retain(|name, _| live.contains(name.as_str()));
        let changed = bounded
            && (previous["hookLogIdentities"].as_object() != Some(&identities)
                || previous["hookLogSweepNext"].as_str() != resume.as_deref());
        if should_persist
            || last_changed
            || changed
            || offset_map_changed(persisted.as_ref(), &pruned)
        {
            let mut extra = Map::new();
            extra.insert(OFFSET_MAP_EXTRA_KEY.to_string(), Value::Object(pruned));
            if bounded {
                extra.insert("hookLogDir".into(), inner.log_dir.clone().into());
                extra.insert("hookLogPrefix".into(), inner.log_prefix.clone().into());
                extra.insert("hookLogIdentities".into(), Value::Object(identities));
                extra.insert("hookLogSweepNext".into(), serde_json::json!(resume));
            }
            inner.state_store.update(
                inner.id,
                InputStatePatch {
                    last_file: Some(newest),
                    last_offset: Some(newest_offset as f64),
                    extra: Some(Value::Object(extra)),
                    ..InputStatePatch::default()
                },
            );
        }
    }
    if inner.cold_start_keep_last_turn_only && cold_start && !entries.is_empty() {
        let mut turn_ids = Vec::new();
        for entry in &entries {
            let label = turn_label(entry);
            if !turn_ids.iter().any(|existing| existing == &label) {
                turn_ids.push(label);
            }
        }
        if turn_ids.len() > 1 {
            let keep = turn_label(entries.last().expect("entries"));
            inner.logger.info(
                "cold start detected, skipping historical turns",
                Some(&string_meta(&[
                    ("skipped", (turn_ids.len() - 1).to_string()),
                    ("totalTurns", turn_ids.len().to_string()),
                    ("keepTurnId", keep.clone()),
                ])),
            );
            entries.retain(|entry| turn_label(entry) == keep);
        }
    }
    Ok(entries)
}

// A delivery prefix uses the normal Hook checkpoint format. Seed the
// cursor map only once, and overlay positions only for admitted records;
// never transfer a physical read-ahead position across an ACK or restart.
pub(crate) struct HookPrefix {
    log_dir: String,
    log_prefix: String,
    last_file: String,
    offsets: Map<String, Value>,
    identities: Map<String, Value>,
}

impl HookPrefix {
    pub(crate) fn advance(&mut self, file: &str, identity: &str, offset: u64) {
        self.offsets.insert(file.into(), offset.into());
        self.identities.insert(file.into(), identity.into());
    }

    pub(crate) fn patch(&self, resume: &str) -> InputStatePatch {
        InputStatePatch {
            last_file: Some(self.last_file.clone()),
            last_offset: Some(
                self.offsets
                    .get(&self.last_file)
                    .and_then(value_u64)
                    .unwrap_or(0) as f64,
            ),
            extra: Some(serde_json::json!({
                OFFSET_MAP_EXTRA_KEY: self.offsets,
                "hookLogIdentities": self.identities,
                "hookLogSweepNext": resume,
                "hookLogDir": self.log_dir,
                "hookLogPrefix": self.log_prefix,
            })),
            ..Default::default()
        }
    }
}

/// A partial row is speculative until the persisted offset reaches its start.
struct PendingHookLine {
    path: PathBuf,
    identity: String,
    start: u64,
    scanned: u64,
    bytes: Vec<u8>,
    oversize: bool,
}

#[derive(Default)]
struct HookRead {
    entries: Vec<AgentActivityEntry>,
    boundaries: Vec<u64>,
    offset: u64,
    identity: Option<String>,
    bytes: u64,
    size: u64,
    closed_partial_tail: bool,
    continues_line: bool,
    deferred_for_memory: bool,
}

async fn collect_hook_file(
    inner: &HookInner,
    path: &Path,
    start_offset: u64,
    previous_identity: Option<&str>,
    mut budget: u64,
    mut work: Option<&mut HookWork>,
    mut entry_budget: Option<&mut HookEntryBudget>,
) -> Result<HookRead, String> {
    let (mut file, identity) = match open_session_file(&path.to_string_lossy()).await {
        Ok(opened) => opened,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(HookRead {
                offset: start_offset,
                ..HookRead::default()
            });
        }
        Err(err) => return Err(err.to_string()),
    };
    let size = identity.size;
    let mut offset = if previous_identity.is_some_and(|saved| !identity.matches_checkpoint(saved)) {
        0
    } else {
        start_offset
    };
    if offset > size {
        inner.logger.info(
            "file truncated, resetting offset",
            Some(&string_meta(&[
                ("file", path.display().to_string()),
                ("recorded", offset.to_string()),
                ("actual", size.to_string()),
            ])),
        );
        offset = 0;
    }
    let key = identity.checkpoint_key();
    let mut historical = false;
    let mut max_record_bytes = MAX_HOOK_RECORD_BYTES;
    if let Some(replay) = &inner.history_replay {
        let name = path
            .file_name()
            .and_then(|v| v.to_str())
            .expect("validated hook filename");
        let today = get_today_date_string();
        let older_day = crate::utils::raw_source::day(name, &inner.log_prefix)
            .is_some_and(|day| day < today.as_str());
        let mut replay = replay.lock().expect("hook replay");
        historical = replay.historical(name, &key, older_day, size, offset);
        if historical {
            budget = budget.min(replay.available());
        }
        max_record_bytes = replay.max_record_bytes;
    }
    let mut read = HookRead {
        offset,
        size,
        identity: Some(key.clone()),
        ..HookRead::default()
    };
    if size <= offset || budget == 0 || work.as_ref().is_some_and(|work| !work.can_process()) {
        return Ok(read);
    }
    let initial_modified = if work.is_some() {
        file.metadata()
            .await
            .ok()
            .and_then(|metadata| metadata.modified().ok())
    } else {
        None
    };
    let scoped = crate::utils::source_access::current().is_some();
    let pending = if scoped {
        let mut pending = inner.pending_line.lock().expect("pending Hook line");
        if pending.as_ref().is_some_and(|row| row.path == path) {
            pending.take()
        } else {
            None
        }
    } else {
        None
    }
    .filter(|row| row.identity == key && row.start == offset && row.scanned <= size);
    let (cursor, mut buf, discarding) = pending
        .map(|row| (row.scanned, row.bytes, row.oversize))
        .unwrap_or_else(|| (offset, Vec::new(), false));
    let prefix = buf.len();
    file.seek(std::io::SeekFrom::Start(cursor))
        .await
        .map_err(|err| err.to_string())?;
    (&mut file)
        .take((size - cursor).min(budget))
        .read_to_end(&mut buf)
        .await
        .map_err(|err| err.to_string())?;

    // The legacy reader can finish its first record in the same cycle.
    if !scoped {
        let limit = (size - offset).min(max_record_bytes);
        let mut has_newline = buf.contains(&b'\n');
        while !has_newline && (buf.len() as u64) < limit {
            let previous = buf.len();
            let chunk = (limit - buf.len() as u64).min(64 * 1024);
            if (&mut file)
                .take(chunk)
                .read_to_end(&mut buf)
                .await
                .map_err(|err| err.to_string())?
                == 0
            {
                break;
            }
            has_newline = buf[previous..].contains(&b'\n');
        }
    }
    read.bytes = (buf.len() - prefix) as u64;
    let scanned = cursor + read.bytes;
    if let Some(replay) = inner.history_replay.as_ref().filter(|_| historical) {
        replay.lock().expect("hook replay").credit -= read.bytes as f64;
    }
    if discarding {
        if let Some(newline) = buf.iter().position(|byte| *byte == b'\n') {
            read.offset = cursor + newline as u64 + 1;
            warn_oversize_hook_line(inner, path, offset, max_record_bytes);
            buf.drain(..=newline);
        } else {
            if work.is_some()
                && scanned == size
                && closed_hook_tail(inner, path, file, &identity, initial_modified).await
            {
                warn_oversize_hook_line(inner, path, offset, max_record_bytes);
                read.offset = size;
                read.closed_partial_tail = true;
                return Ok(read);
            }
            read.continues_line = scanned < size;
            *inner.pending_line.lock().expect("pending Hook line") = Some(PendingHookLine {
                path: path.to_owned(),
                identity: key,
                start: offset,
                scanned,
                bytes: Vec::new(),
                oversize: true,
            });
            return Ok(read);
        }
    }
    let complete_len = buf
        .iter()
        .rposition(|byte| *byte == b'\n')
        .map_or(0, |end| end + 1);
    let complete_end = read.offset + complete_len as u64;
    let delivery = inner.record_delivery.get();
    for raw_line in buf[..complete_len].split_inclusive(|byte| *byte == b'\n') {
        if let Some(work) = work.as_deref_mut() {
            if !work.can_process() || (!scoped && raw_line.len() as u64 > max_record_bytes) {
                break;
            }
            work.records += 1;
            if work.records.is_multiple_of(32) {
                tokio::task::yield_now().await;
            }
        }
        if scoped && raw_line.len() as u64 > max_record_bytes {
            warn_oversize_hook_line(inner, path, read.offset, max_record_bytes);
            read.offset += raw_line.len() as u64;
            continue;
        }
        read.offset += raw_line.len() as u64;
        let line = String::from_utf8_lossy(&raw_line[..raw_line.len() - 1]);
        if line.trim().is_empty() {
            continue;
        }
        let parsed: Value = match serde_json::from_str(&line) {
            Ok(value) => value,
            Err(err) => {
                inner.logger.warn(
                    "invalid JSONL line",
                    Some(&string_meta(&[
                        ("error", err.to_string()),
                        ("line", line.chars().take(200).collect()),
                    ])),
                );
                continue;
            }
        };
        let Value::Object(record) = parsed else {
            continue;
        };
        match (inner.transform)(record).await {
            Ok(Some(mut entry)) => {
                use crate::normalization::agent_content_policy::strip_agent_message_content;
                if delivery.is_some_and(|plan| plan.strip_content) {
                    strip_agent_message_content(&mut entry);
                }
                if let Some(budget) = entry_budget.as_deref_mut() {
                    let mut bytes = if delivery.is_some() {
                        crate::sdk::session_delivery::leaf_heap_bytes(&entry)
                    } else {
                        entry.estimated_heap_bytes()
                    };
                    if delivery.is_some() && bytes > budget.capacity {
                        strip_agent_message_content(&mut entry);
                        bytes = crate::sdk::session_delivery::leaf_heap_bytes(&entry);
                        if bytes > budget.capacity {
                            inner.logger.warn(
                                &format!(
                                    "Hook event metadata exceeds SDK memory budget at {}:{}; skipped",
                                    path.display(),
                                    read.offset - raw_line.len() as u64
                                ),
                                None,
                            );
                            continue;
                        }
                    }
                    if !budget.reserve(bytes) {
                        // Submit the complete prefix and retry this row from
                        // the same file after the prefix is durably accepted.
                        read.offset -= raw_line.len() as u64;
                        read.deferred_for_memory = true;
                        break;
                    }
                }
                if delivery.is_some() {
                    read.boundaries.push(read.offset);
                }
                read.entries.push(entry);
            }
            Ok(None) => {}
            Err(err) => {
                inner.logger.warn(
                    "invalid JSONL line",
                    Some(&string_meta(&[
                        ("error", err),
                        ("line", line.chars().take(200).collect()),
                    ])),
                );
            }
        }
    }
    if work.is_some() && scanned == size && read.offset == complete_end && read.offset < size {
        read.closed_partial_tail =
            closed_hook_tail(inner, path, file, &identity, initial_modified).await;
    }
    if scoped
        && read.offset == complete_end
        && !read.closed_partial_tail
        && complete_len < buf.len()
    {
        read.continues_line = scanned < size;
        let oversize = (buf.len() - complete_len) as u64 >= max_record_bytes;
        let bytes = if oversize {
            Vec::new()
        } else {
            buf.split_off(complete_len)
        };
        *inner.pending_line.lock().expect("pending Hook line") = Some(PendingHookLine {
            path: path.to_owned(),
            identity: key,
            start: read.offset,
            scanned,
            bytes,
            oversize,
        });
    }
    Ok(read)
}

fn warn_oversize_hook_line(inner: &HookInner, path: &Path, offset: u64, limit: u64) {
    inner.logger.warn(
        &format!(
            "skipping Hook record beyond {limit} bytes at {}:{offset}",
            path.display()
        ),
        None,
    );
}

async fn closed_hook_tail(
    inner: &HookInner,
    path: &Path,
    file: tokio::fs::File,
    expected: &crate::utils::file_identity::OpenedFileIdentity,
    modified: Option<std::time::SystemTime>,
) -> bool {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    let Some(modified) = modified else {
        return false;
    };
    let base = path.with_file_name(crate::utils::raw_source::base_name(name));
    let cutoff = chrono::Local::now().date_naive() - chrono::Days::new(2);
    let source_day = crate::utils::raw_source::day(name, &inner.log_prefix)
        .and_then(|day| chrono::NaiveDate::parse_from_str(day, "%Y-%m-%d").ok());
    let old_file = source_day.is_some_and(|day| day < cutoff)
        && chrono::DateTime::<chrono::Local>::from(modified).date_naive() < cutoff;
    let name = name.to_owned();
    let sequence = crate::utils::raw_source::segment(&name).map_or(0, |(_, seq)| seq);
    let key = expected.checkpoint_key();
    let size = expected.size;
    let opened = file.into_std().await;
    let scope = crate::utils::source_access::current();
    tokio::task::spawn_blocking(move || {
        struct Restore(Option<Arc<crate::utils::source_access::SourceScope>>);
        impl Drop for Restore {
            fn drop(&mut self) {
                crate::utils::source_access::install(self.0.take());
            }
        }
        let _restore = Restore(crate::utils::source_access::current());
        crate::utils::source_access::install(scope);
        let Ok(active) = crate::utils::raw_source::active(&base) else {
            return false;
        };
        let newer = active
            .as_deref()
            .and_then(crate::utils::raw_source::segment)
            .is_some_and(|(_, seq)| seq > sequence);
        let aged = old_file
            && match active.as_deref() {
                Some(active) => active == name,
                None => sequence == 0,
            };
        (newer || aged)
            && opened
                .metadata()
                .and_then(|metadata| metadata.modified())
                .ok()
                == Some(modified)
            && crate::utils::file_identity::identity_from_open(&opened)
                .is_ok_and(|current| current.size == size && current.matches_checkpoint(&key))
    })
    .await
    .unwrap_or(false)
}

async fn list_hook_log_files(log_dir: &str, prefix: &str) -> Vec<String> {
    let mut names = Vec::new();
    let mut dir = match tokio::fs::read_dir(log_dir).await {
        Ok(dir) => dir,
        Err(_) => return names,
    };
    while let Ok(Some(entry)) = dir.next_entry().await {
        let name = entry.file_name().to_string_lossy().to_string();
        if is_hook_log_file(&crate::utils::raw_source::base_name(&name), prefix) {
            names.push(name);
        }
    }
    names.sort_by_cached_key(|name| {
        (
            crate::utils::raw_source::base_name(name),
            crate::utils::raw_source::segment(name).map_or(0, |(_, seq)| seq),
        )
    });
    names
}

pub(crate) fn is_hook_log_file(name: &str, prefix: &str) -> bool {
    let head = format!("{prefix}-");
    let Some(suffix) = name.strip_prefix(&head) else {
        return false;
    };
    HOOK_DATE_FILE.is_match(suffix)
}

fn candidate_file_names(
    prefix: &str,
    file_names: &[String],
    last_file: Option<&str>,
    today: &str,
) -> Vec<String> {
    let today_name = format!("{prefix}-{today}.jsonl");
    let mut names = Vec::new();
    let mut push = |name: &str| {
        if file_names.iter().any(|existing| existing == name)
            && !names.iter().any(|existing| existing == name)
        {
            names.push(name.to_string());
        }
    };
    let start = file_names.len().saturating_sub(RECENT_LOG_FILE_LIMIT);
    for name in &file_names[start..] {
        push(name);
    }
    if let Some(last) = last_file {
        push(last);
    }
    push(&today_name);
    names.sort();
    names
}

fn persisted_offset_map(state: &InputState) -> Option<BTreeMap<String, u64>> {
    let extra = state.extra()?;
    let raw = extra.get(OFFSET_MAP_EXTRA_KEY)?.as_object()?;
    let mut offsets = BTreeMap::new();
    for (name, value) in raw {
        if let Some(offset) = value_u64(value) {
            offsets.insert(name.clone(), offset);
        }
    }
    if offsets.is_empty() {
        None
    } else {
        Some(offsets)
    }
}

pub(crate) fn hook_file_cursor(state: &InputState, name: &str) -> (Option<u64>, Option<String>) {
    let extra = state.extra();
    let saved = extra
        .as_ref()
        .and_then(|extra| extra[OFFSET_MAP_EXTRA_KEY].get(name).and_then(value_u64))
        .or_else(|| {
            (state.last_file() == Some(name))
                .then(|| state.last_offset())
                .flatten()
                .filter(|n| n.is_finite() && *n >= 0.0)
                .map(|n| n as u64)
        });
    let identity = extra.as_ref().and_then(|extra| {
        extra["hookLogIdentities"]
            .get(name)
            .and_then(Value::as_str)
            .map(str::to_owned)
    });
    (saved, identity)
}

/// Unlike normal startup, changing ownership must not silently discard a
/// broken offset entry and continue from whatever remains.
pub(crate) fn has_usable_hook_log_cursor(state: &InputState) -> bool {
    fn is_basename(name: &str) -> bool {
        !name.is_empty() && !matches!(name, "." | "..") && !name.contains(['/', '\\', ':', '\0'])
    }

    let extra = state.extra();
    if let Some(offsets) = extra
        .as_ref()
        .and_then(|value| value.get(OFFSET_MAP_EXTRA_KEY))
        .and_then(Value::as_object)
        .filter(|offsets| !offsets.is_empty())
    {
        return offsets
            .iter()
            .all(|(name, offset)| is_basename(name) && value_u64(offset).is_some());
    }
    state.last_file().is_some_and(is_basename)
        && state
            .last_offset()
            .is_some_and(|offset| offset.is_finite() && offset >= 0.0)
}

fn offset_map_changed(previous: Option<&BTreeMap<String, u64>>, next: &Map<String, Value>) -> bool {
    let Some(previous) = previous else {
        return true;
    };
    if previous.len() != next.len() {
        return true;
    }
    next.iter().any(|(name, value)| {
        value_u64(value)
            .map(|offset| previous.get(name).copied() != Some(offset))
            .unwrap_or(true)
    })
}

async fn seed_offset_map(
    log_dir: &str,
    prefix: &str,
    file_names: &[String],
    state: &InputState,
    today: &str,
) -> BTreeMap<String, u64> {
    let mut offsets = BTreeMap::new();
    for name in file_names {
        if crate::utils::raw_source::segment(name).is_some() {
            continue;
        }
        let path = Path::new(log_dir).join(name);
        let size = if crate::utils::source_access::current().is_some() {
            match crate::utils::source_access::check(&path) {
                Ok(()) => tokio::fs::symlink_metadata(&path)
                    .await
                    .ok()
                    .filter(|meta| meta.is_file())
                    .map_or(0, |meta| meta.len()),
                Err(_) => 0,
            }
        } else {
            tokio::fs::metadata(&path)
                .await
                .map(|meta| meta.len())
                .unwrap_or(0)
        };
        offsets.insert(name.clone(), size);
    }
    let today_name = format!("{prefix}-{today}.jsonl");
    if let Some(last) = state.last_file() {
        if file_names.iter().any(|name| name == last) {
            let resume = state.last_offset().unwrap_or(0.0).max(0.0) as u64;
            offsets.insert(last.to_string(), resume);
            if last != today_name && file_names.iter().any(|name| name == &today_name) {
                offsets.insert(today_name, 0);
            }
            return offsets;
        }
    }
    if file_names.iter().any(|name| name == &today_name) {
        offsets.insert(today_name, 0);
    }
    offsets
}

fn has_last_file(state: &InputState) -> bool {
    state.last_file().is_some_and(|value| !value.is_empty())
}

fn turn_label(entry: &AgentActivityEntry) -> String {
    match entry.turn_id.as_deref() {
        Some(value) if !value.is_empty() => value.to_string(),
        _ => "unknown".to_string(),
    }
}

fn value_u64(value: &Value) -> Option<u64> {
    if let Some(number) = value.as_u64() {
        return Some(number);
    }
    if let Some(number) = value.as_i64() {
        return u64::try_from(number).ok();
    }
    let number = value.as_f64()?;
    if number.is_finite() && number >= 0.0 {
        Some(number as u64)
    } else {
        None
    }
}

/// Shared `transformHookRecord` for hook JSONL agents.
pub async fn transform_hook_record(
    record: &Map<String, Value>,
    agent_type: ClientType,
    git_namespace: &str,
) -> Result<Option<AgentActivityEntry>, String> {
    let Some(raw_event) = non_empty_string(record.get("event.name")) else {
        return Ok(None);
    };
    let mut opts = record
        .iter()
        .map(|(key, value)| {
            // The builder reads these large payloads from the original record.
            let value = if is_canonical_payload_key(key) {
                Value::Null
            } else {
                value.clone()
            };
            (key.clone(), value)
        })
        .collect();
    set_string(
        &mut opts,
        "time_unix_nano",
        non_empty_string(record.get("time_unix_nano")),
    );
    set_string(
        &mut opts,
        "observed_time_unix_nano",
        non_empty_string(record.get("observed_time_unix_nano")),
    );
    set_string(
        &mut opts,
        "event.id",
        non_empty_string(record.get("event.id")),
    );
    opts.insert(
        "event.name".to_string(),
        Value::String(
            normalize_event_name(Some(&Value::String(raw_event)))
                .as_str()
                .to_string(),
        ),
    );
    opts.insert(
        "user.id".to_string(),
        Value::String(non_empty_string(record.get("user.id")).unwrap_or_default()),
    );
    opts.insert(
        "gen_ai.session.id".to_string(),
        Value::String(
            non_empty_string(record.get("gen_ai.session.id"))
                .or_else(|| non_empty_string(record.get("session.id")))
                .unwrap_or_default(),
        ),
    );
    set_string(
        &mut opts,
        "gen_ai.turn.id",
        non_empty_string(record.get("gen_ai.turn.id"))
            .or_else(|| non_empty_string(record.get("turn.id"))),
    );
    set_string(
        &mut opts,
        "gen_ai.step.id",
        non_empty_string(record.get("gen_ai.step.id"))
            .or_else(|| non_empty_string(record.get("step.id"))),
    );
    opts.insert(
        "gen_ai.agent.type".to_string(),
        Value::String(agent_type.as_str().to_string()),
    );
    set_string(
        &mut opts,
        "gen_ai.provider.name",
        non_empty_string(record.get("gen_ai.provider.name"))
            .or_else(|| non_empty_string(record.get("provider.name"))),
    );
    set_string(
        &mut opts,
        "gen_ai.request.model",
        non_empty_string(record.get("gen_ai.request.model"))
            .or_else(|| non_empty_string(record.get("request.model"))),
    );
    set_string(
        &mut opts,
        "gen_ai.response.model",
        non_empty_string(record.get("gen_ai.response.model"))
            .or_else(|| non_empty_string(record.get("response.model"))),
    );
    set_string(
        &mut opts,
        "response.finish_reasons",
        non_empty_string(record.get("response.finish_reasons")),
    );
    set_number(
        &mut opts,
        "gen_ai.usage.input_tokens",
        first_finite_number(record, &["gen_ai.usage.input_tokens", "usage.input_tokens"]),
    );
    set_number(
        &mut opts,
        "gen_ai.usage.output_tokens",
        first_finite_number(
            record,
            &["gen_ai.usage.output_tokens", "usage.output_tokens"],
        ),
    );
    set_number(
        &mut opts,
        "gen_ai.usage.cache_read.input_tokens",
        first_finite_number(
            record,
            &[
                "gen_ai.usage.cache_read.input_tokens",
                "usage.cache_read_tokens",
            ],
        ),
    );
    set_number(
        &mut opts,
        "gen_ai.usage.total_tokens",
        first_finite_number(record, &["gen_ai.usage.total_tokens", "usage.total_tokens"]),
    );
    set_string(
        &mut opts,
        "gen_ai.input.messages_hash",
        non_empty_string(record.get("gen_ai.input.messages_hash"))
            .or_else(|| non_empty_string(record.get("input.messages_hash"))),
    );
    set_string(
        &mut opts,
        "gen_ai.tool.name",
        non_empty_string(record.get("gen_ai.tool.name"))
            .or_else(|| non_empty_string(record.get("tool.name"))),
    );
    set_string(
        &mut opts,
        "gen_ai.tool.call.id",
        non_empty_string(record.get("gen_ai.tool.call.id"))
            .or_else(|| non_empty_string(record.get("tool.call.id"))),
    );
    set_string(
        &mut opts,
        "tool.result.status",
        non_empty_string(record.get("tool.result.status")),
    );
    set_number(
        &mut opts,
        "gen_ai.tool.call.duration",
        first_finite_number(
            record,
            &[
                "gen_ai.tool.call.duration",
                "gen_ai.tool.call.duration_ms",
                "tool.result.duration",
                "tool.result.duration_ms",
            ],
        ),
    );
    set_string(
        &mut opts,
        "gen_ai.skill.name",
        non_empty_string(record.get("gen_ai.skill.name")),
    );
    set_string(
        &mut opts,
        "gen_ai.skill.id",
        non_empty_string(record.get("gen_ai.skill.id")),
    );
    set_string(
        &mut opts,
        "gen_ai.skill.description",
        non_empty_string(record.get("gen_ai.skill.description")),
    );
    set_string(
        &mut opts,
        "gen_ai.skill.version",
        non_empty_string(record.get("gen_ai.skill.version")),
    );
    set_string(
        &mut opts,
        "error.type",
        non_empty_string(record.get("error.type")),
    );
    set_string(
        &mut opts,
        "error.message",
        non_empty_string(record.get("error.message")),
    );

    let mut entry = build_shared_hook_activity_entry(opts, record);
    enrich_canonical_entry_with_git(&mut entry, record, git_namespace).await?;
    Ok(Some(entry))
}

#[derive(Default)]
pub struct CanonicalHookOptions {
    pub preserve_safe_custom_top_level_fields: bool,
}

pub fn build_canonical_hook_entry(
    record: &Map<String, Value>,
    fallback_agent_type: &str,
    attributes: Option<&Map<String, Value>>,
    options: CanonicalHookOptions,
) -> Option<AgentActivityEntry> {
    if !is_canonical_hook_record(record) {
        return None;
    }
    let mut opts = Map::new();
    for (key, raw) in record {
        if !is_canonical_key(key) {
            continue;
        }
        let value = if is_canonical_payload_key(key) {
            Value::Null
        } else {
            raw.clone()
        };
        opts.insert(key.clone(), value);
    }
    let agent_type = non_empty_string(record.get("gen_ai.agent.type"))
        .unwrap_or_else(|| fallback_agent_type.to_string());
    opts.insert("gen_ai.agent.type".to_string(), Value::String(agent_type));
    if !truthy_json(opts.get("gen_ai.request.model")) {
        opts.insert(
            "gen_ai.request.model".to_string(),
            Value::String("unknown".to_string()),
        );
    }
    if !truthy_json(opts.get("gen_ai.response.model")) {
        let request = opts
            .get("gen_ai.request.model")
            .cloned()
            .unwrap_or(Value::String("unknown".to_string()));
        opts.insert("gen_ai.response.model".to_string(), request);
    }
    if let Some(attributes) = attributes {
        opts.insert(
            "attributes".to_string(),
            Value::Object(json_object_from(attributes)),
        );
    } else {
        opts.insert("attributes".to_string(), Value::Object(Map::new()));
    }
    let mut entry = build_standard_with_canonical_payloads(&opts, Some(record));
    if options.preserve_safe_custom_top_level_fields {
        attach_safe_custom_top_level_fields(&mut entry, record);
    }
    Some(entry)
}

fn attach_safe_custom_top_level_fields(
    entry: &mut AgentActivityEntry,
    record: &Map<String, Value>,
) {
    let existing = serde_json::to_value(&*entry).unwrap_or(Value::Null);
    for (raw_key, raw_value) in record {
        if is_canonical_key(raw_key) {
            continue;
        }
        let key = raw_key.trim();
        if key.is_empty() || key.contains(',') || key.contains('=') || is_reserved_key(key) {
            continue;
        }
        if SENSITIVE_FIELD_NAME.is_match(key) {
            continue;
        }
        let Some(text) = raw_value.as_str() else {
            continue;
        };
        let value = text.trim();
        if value.is_empty() || value.len() > MAX_CUSTOM_FIELD_VALUE_LENGTH || value.contains(',') {
            continue;
        }
        if existing.get(key).is_some() {
            continue;
        }
        entry
            .extra
            .insert(key.to_string(), Value::String(value.to_string()));
    }
}

fn is_canonical_hook_record(record: &Map<String, Value>) -> bool {
    record.get("event.name").and_then(Value::as_str).is_some()
        && record
            .get("gen_ai.agent.type")
            .and_then(Value::as_str)
            .is_some()
}

fn is_canonical_key(key: &str) -> bool {
    CANONICAL_KEYS.contains(&key)
        || CANONICAL_PREFIXES
            .iter()
            .any(|prefix| key.starts_with(prefix))
}

fn truthy_json(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|value| value != 0.0),
        Some(Value::Array(items)) => !items.is_empty(),
        Some(Value::Object(map)) => !map.is_empty(),
    }
}

pub fn json_object_from(value: &Map<String, Value>) -> Map<String, Value> {
    let mut out = Map::new();
    for (key, raw) in value {
        if let Some(json) = json_value_from(raw) {
            out.insert(key.clone(), json);
        }
    }
    out
}

fn json_value_from(value: &Value) -> Option<Value> {
    Some(value.clone())
}

pub fn strip_token_cost_fields(entry: &mut AgentActivityEntry) {
    entry.input_tokens = None;
    entry.output_tokens = None;
    entry.cache_read_input_tokens = None;
    entry.cache_creation_input_tokens = None;
    entry.total_tokens = None;
    entry.input_cost = None;
    entry.output_cost = None;
    entry.cache_read_input_cost = None;
    entry.cache_creation_input_cost = None;
    entry.total_cost = None;
}

fn non_empty_string(value: Option<&Value>) -> Option<String> {
    match value {
        Some(Value::String(text)) if !text.is_empty() => Some(text.clone()),
        _ => None,
    }
}

fn set_string(map: &mut Map<String, Value>, key: &str, value: Option<String>) {
    match value {
        Some(text) => {
            map.insert(key.to_string(), Value::String(text));
        }
        None => {
            map.remove(key);
        }
    }
}

fn set_number(map: &mut Map<String, Value>, key: &str, value: Option<Value>) {
    match value {
        Some(number) => {
            map.insert(key.to_string(), number);
        }
        None => {
            map.remove(key);
        }
    }
}

fn first_finite_number(record: &Map<String, Value>, keys: &[&str]) -> Option<Value> {
    for key in keys {
        let Some(value) = record.get(*key) else {
            continue;
        };
        if value.as_f64().is_some_and(|number| number.is_finite()) {
            return Some(value.clone());
        }
    }
    None
}

fn string_meta(pairs: &[(&str, String)]) -> Map<String, Value> {
    pairs
        .iter()
        .map(|(key, value)| ((*key).to_string(), Value::String(value.clone())))
        .collect()
}

pub struct SessionInputOptions {
    pub state_store: Arc<StateStore>,
    pub session_dir: Option<String>,
    pub file_pattern: Option<String>,
    pub poll_interval_ms: Option<u64>,
}

pub struct SessionJsonlInput {
    id: &'static str,
    agent_type: ClientType,
    tail: Arc<SessionTail>,
    poll: PollLoop,
    on_line: LineFn,
}

pub struct SessionTail {
    pub id: &'static str,
    pub session_dir: String,
    pub file_pattern: String,
    pub state_store: Arc<StateStore>,
    pub logger: BoundLogger,
    warned: Mutex<VecDeque<String>>,
}

impl SessionJsonlInput {
    pub(crate) fn sdk_hosted(
        self,
        strip_message_content: bool,
        session_delivery: Arc<crate::sdk::session_delivery::SessionDelivery>,
    ) -> Arc<crate::inputs::base::HostedInput<SdkSessionBody>> {
        let interval = self.poll.interval_ms();
        let store = Arc::clone(&self.tail.state_store);
        crate::inputs::base::HostedInput::new(
            SdkSessionBody {
                input: self,
                position: Mutex::new(None),
                strip_message_content,
                session_delivery,
            },
            "SdkSessionInput",
            store,
            Some(interval),
        )
    }

    pub fn runtime_info(&self) -> crate::inputs::base::InputRuntimeInfo {
        crate::inputs::base::InputRuntimeInfo {
            poll_interval_ms: self.poll.interval_ms(),
            source_paths: vec![self.tail.session_dir.clone()],
        }
    }

    pub fn new(
        logger_name: &'static str,
        id: &'static str,
        agent_type: ClientType,
        default_dir: &str,
        default_pattern: &str,
        opts: SessionInputOptions,
        on_line: LineFn,
    ) -> Self {
        let logger = create_logger(logger_name);
        let poll_ms = resolve_poll_interval_ms(opts.poll_interval_ms, DEFAULT_POLL_INTERVAL_MS);
        let state_store = Arc::clone(&opts.state_store);
        let tail = Arc::new(SessionTail {
            id,
            session_dir: opts
                .session_dir
                .unwrap_or_else(|| resolve_home(default_dir)),
            file_pattern: opts
                .file_pattern
                .unwrap_or_else(|| default_pattern.to_string()),
            state_store: opts.state_store,
            logger: logger.clone(),
            warned: Mutex::new(VecDeque::new()),
        });
        Self {
            id,
            agent_type,
            tail,
            poll: PollLoop::with_source(
                poll_ms,
                logger,
                state_store,
                (id == "hermes-agent-log").then_some(id),
            ),
            on_line,
        }
    }

    pub fn id(&self) -> &'static str {
        self.id
    }

    pub fn agent_type(&self) -> ClientType {
        self.agent_type
    }

    pub fn collection_method(&self) -> CollectionMethod {
        CollectionMethod::SessionFilePolling
    }

    pub(crate) fn request_collection(&self) {
        self.poll.request_collection();
    }

    pub fn session_dir(&self) -> &str {
        &self.tail.session_dir
    }

    pub fn state_store(&self) -> &Arc<StateStore> {
        &self.tail.state_store
    }

    pub fn running(&self) -> bool {
        self.poll.running()
    }

    pub fn on_entries<F>(&self, listener: F)
    where
        F: Fn(&[AgentActivityEntry]) + Send + Sync + 'static,
    {
        self.poll.on_entries(listener);
    }

    pub async fn discover_session_files(&self) -> Vec<String> {
        self.tail.discover_matching_files().await
    }

    pub async fn collect_entries(&self) -> Result<Vec<AgentActivityEntry>, String> {
        let files = self.tail.discover_matching_files().await;
        let mut entries = Vec::new();
        for path in files {
            entries.extend(self.tail.read_new_lines(&path, &self.on_line).await?);
        }
        Ok(entries)
    }

    pub async fn start(&self) {
        let this_tail = Arc::clone(&self.tail);
        let on_line = Arc::clone(&self.on_line);
        self.poll
            .start(
                box_hook(|| async {}),
                box_collect(move || {
                    let tail = Arc::clone(&this_tail);
                    let on_line = Arc::clone(&on_line);
                    async move {
                        let files = tail.discover_matching_files().await;
                        let mut entries = Vec::new();
                        for path in files {
                            entries.extend(tail.read_new_lines(&path, &on_line).await?);
                        }
                        Ok(entries)
                    }
                }),
                box_hook(|| async {}),
            )
            .await;
    }

    pub fn ownership_warning_count(&self) -> usize {
        self.tail.warned.lock().expect("ownership warnings").len()
    }

    pub async fn stop(&self) {
        self.poll.stop().await;
    }
}

pub(crate) struct SdkSessionBody {
    input: SessionJsonlInput,
    position: Mutex<Option<String>>,
    strip_message_content: bool,
    session_delivery: Arc<crate::sdk::session_delivery::SessionDelivery>,
}

struct SdkSessionRead<'a> {
    budget: usize,
    strip_message_content: bool,
    journal: &'a crate::sdk::session_delivery::SessionDelivery,
}

struct SessionChunk {
    entries: Vec<AgentActivityEntry>,
    remaining_budget: Option<usize>,
}

impl SessionChunk {
    fn empty(remaining_budget: Option<usize>) -> Self {
        Self {
            entries: Vec::new(),
            remaining_budget,
        }
    }
}

#[async_trait::async_trait]
impl crate::inputs::base::InputBody for SdkSessionBody {
    fn checkpoint_namespaces(&self) -> Option<Vec<String>> {
        Some(vec![self.id().into()])
    }

    fn id(&self) -> &str {
        self.input.id()
    }

    fn agent_type(&self) -> ClientType {
        self.input.agent_type()
    }

    fn collection_method(&self) -> CollectionMethod {
        CollectionMethod::SessionFilePolling
    }

    async fn collect(
        &self,
        _: &crate::inputs::base::InputRuntime,
    ) -> anyhow::Result<Vec<AgentActivityEntry>> {
        crate::utils::source_access::check(self.input.session_dir())?;
        let files = self.input.discover_session_files().await;
        let position = self.position.lock().unwrap().clone();
        let mut entries = Vec::new();
        let mut budget = crate::utils::source_access::entry_buffer_limit().unwrap_or(usize::MAX);
        let start = files.partition_point(|file| position.as_ref().is_some_and(|p| file <= p));
        let cap = crate::utils::source_access::file_limit(files.len()).min(files.len());
        for file in files.iter().cycle().skip(start).take(cap) {
            let batch = self
                .input
                .tail
                .read_session_chunk(
                    file,
                    &self.input.on_line,
                    Some(SdkSessionRead {
                        budget,
                        strip_message_content: self.strip_message_content,
                        journal: &self.session_delivery,
                    }),
                )
                .await
                .map_err(anyhow::Error::msg)?;
            budget = batch.remaining_budget.expect("budgeted session chunk");
            entries.extend(batch.entries);
            *self.position.lock().unwrap() = Some(file.clone());
            if budget < 64 * 1024 {
                break;
            }
        }
        self.session_delivery.mark_entries(&mut entries)?;
        Ok(entries)
    }
}

impl SessionTail {
    pub async fn discover_matching_files(&self) -> Vec<String> {
        let mut dir = match tokio::fs::read_dir(&self.session_dir).await {
            Ok(dir) => dir,
            Err(err) => {
                if is_unreadable_io(&err) {
                    self.diagnose_unreadable_path(&self.session_dir, "session directory")
                        .await;
                    return Vec::new();
                }
                if err.kind() != std::io::ErrorKind::NotFound {
                    self.logger.warn(
                        "failed to discover session files",
                        Some(&string_meta(&[
                            ("sessionDir", self.session_dir.clone()),
                            ("error", err.to_string()),
                        ])),
                    );
                }
                return Vec::new();
            }
        };
        let mut files = Vec::new();
        while let Ok(Some(entry)) = dir.next_entry().await {
            let name = entry.file_name().to_string_lossy().to_string();
            let file_type = match entry.file_type().await {
                Ok(kind) => kind,
                Err(_) => continue,
            };
            let base = crate::utils::raw_source::base_name(&name);
            if file_type.is_file() && glob_match(&self.file_pattern, &base) {
                files.push(
                    Path::new(&self.session_dir)
                        .join(name)
                        .to_string_lossy()
                        .to_string(),
                );
            }
        }
        files.sort();
        files
    }

    pub async fn read_new_lines(
        &self,
        file_path: &str,
        on_line: &LineFn,
    ) -> Result<Vec<AgentActivityEntry>, String> {
        Ok(self
            .read_session_chunk(file_path, on_line, None)
            .await?
            .entries)
    }

    async fn read_session_chunk(
        &self,
        file_path: &str,
        on_line: &LineFn,
        sdk: Option<SdkSessionRead<'_>>,
    ) -> Result<SessionChunk, String> {
        let (file, identity) = match open_session_file(file_path).await {
            Ok(opened) => opened,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return Ok(SessionChunk::empty(sdk.as_ref().map(|read| read.budget)));
            }
            Err(err) if is_unreadable_io(&err) => {
                self.diagnose_unreadable_path(file_path, "event file").await;
                return Ok(SessionChunk::empty(sdk.as_ref().map(|read| read.budget)));
            }
            Err(err) => return Err(err.to_string()),
        };
        self.read_opened_lines(file_path, on_line, file, identity, sdk)
            .await
    }

    async fn read_opened_lines(
        &self,
        file_path: &str,
        on_line: &LineFn,
        mut file: tokio::fs::File,
        identity: crate::utils::file_identity::OpenedFileIdentity,
        sdk: Option<SdkSessionRead<'_>>,
    ) -> Result<SessionChunk, String> {
        let state_key = format!("{}:{file_path}", self.id);
        let budget = sdk.as_ref().map(|read| read.budget);
        let record_key = sdk.as_ref().map(|_| Arc::<str>::from(state_key.as_str()));
        let inode = identity.ino;
        let prev = self.state_store.get(&state_key);
        let prev_inode = prev
            .extra()
            .as_ref()
            .and_then(|extra| extra.get("inode"))
            .and_then(value_u64);
        let prev_dev = prev
            .extra()
            .as_ref()
            .and_then(|extra| extra.get("dev"))
            .and_then(value_u64);
        let replaced = (prev_inode.is_some() && prev_inode != Some(inode))
            || (prev_dev.is_some() && prev_dev != Some(identity.dev));
        if replaced {
            self.state_store.set_offset(&state_key, 0.0);
            self.store_identity(&state_key, &identity);
        }
        let mut offset = self.state_store.get_offset(&state_key).max(0.0) as u64;
        let size = identity.size;
        let truncated = offset > 0 && size < offset;
        if truncated {
            self.logger.info(
                "file truncated or rotated, resetting offset",
                Some(&string_meta(&[
                    ("file", file_path.to_string()),
                    ("recorded", offset.to_string()),
                    ("actual", size.to_string()),
                ])),
            );
            offset = 0;
            self.state_store.set_offset(&state_key, 0.0);
            self.store_identity(&state_key, &identity);
        }
        if budget.is_some() && (replaced || truncated) {
            self.state_store.update(
                &state_key,
                InputStatePatch {
                    extra: Some(serde_json::json!({"sdkDiscardingLongLine": false})),
                    ..Default::default()
                },
            );
        }
        if size <= offset {
            return Ok(SessionChunk::empty(budget));
        }
        file.seek(std::io::SeekFrom::Start(offset))
            .await
            .map_err(|err| err.to_string())?;
        let remaining = size.saturating_sub(offset) as usize;
        const MAX_RECORD: usize = 8 * 1024 * 1024;
        let want = if budget.is_some() {
            remaining.min(crate::utils::source_access::read_limit(256 * 1024))
        } else {
            remaining
        };
        let mut buf = vec![0_u8; want];
        let mut filled = 0;
        loop {
            let n = file
                .read(&mut buf[filled..])
                .await
                .map_err(|err| err.to_string())?;
            if n == 0 {
                break;
            }
            filled += n;
            if filled != buf.len() {
                continue;
            }
            if budget.is_some()
                && filled < remaining
                && filled < MAX_RECORD
                && !buf.contains(&b'\n')
            {
                buf.resize(remaining.min(MAX_RECORD).min(filled.saturating_mul(2)), 0);
            } else {
                break;
            }
        }
        buf.truncate(filled);
        if self.id == "hermes-agent-log" && offset == 0 && prev.get_field("lastOffset").is_none() {
            // A file with only a partial line still has a usable cursor.
            // Persist zero with its identity, not the number of bytes read.
            self.state_store.set_offset(&state_key, 0.0);
        }
        self.store_identity(&state_key, &identity);
        let discarding = !replaced
            && !truncated
            && prev.extra().is_some_and(|extra| {
                extra.get("sdkDiscardingLongLine").and_then(Value::as_bool) == Some(true)
            });
        let mut accepted = 0usize;
        if budget.is_some() && (discarding || (filled == MAX_RECORD && !buf.contains(&b'\n'))) {
            accepted = buf
                .iter()
                .position(|byte| *byte == b'\n')
                .map_or(filled, |index| index + 1);
            let still_discarding = buf.get(accepted.saturating_sub(1)) != Some(&b'\n');
            if !discarding {
                self.logger.warn("oversized session record skipped", None);
            }
            self.state_store.update(
                &state_key,
                InputStatePatch {
                    extra: Some(serde_json::json!({"sdkDiscardingLongLine": still_discarding})),
                    ..Default::default()
                },
            );
        }
        let mut entries = Vec::new();
        let mut available = budget;
        let full_budget = crate::utils::source_access::entry_buffer_limit().unwrap_or(usize::MAX);
        for raw in buf[accepted..].split_inclusive(|byte| *byte == b'\n') {
            if raw.last() != Some(&b'\n') {
                break;
            }
            let line = String::from_utf8_lossy(raw);
            if !line.trim().is_empty() {
                match serde_json::from_str::<Map<String, Value>>(&line) {
                    Ok(record) => {
                        match on_line(record, file_path.to_owned()).await {
                            Ok(Some(mut entry)) => {
                                if sdk.as_ref().is_some_and(|read| read.strip_message_content) {
                                    crate::normalization::agent_content_policy::strip_agent_message_content(&mut entry);
                                }
                                if let Some(free) = &mut available {
                                    let bytes =
                                        crate::sdk::session_delivery::leaf_heap_bytes(&entry);
                                    if bytes > full_budget {
                                        // No later cycle can accept this complete record.
                                        // Commit its skipped offset with the accepted prefix.
                                        let meta = Map::from_iter([
                                            ("file".to_owned(), Value::from(file_path)),
                                            (
                                                "lineOffset".to_owned(),
                                                Value::from(offset + accepted as u64),
                                            ),
                                            ("estimatedBytes".to_owned(), Value::from(bytes)),
                                            ("budgetBytes".to_owned(), Value::from(full_budget)),
                                        ]);
                                        self.logger.warn(
                                            "session record exceeds SDK memory budget; skipped",
                                            Some(&meta),
                                        );
                                        accepted += raw.len();
                                        continue;
                                    }
                                    if bytes > *free {
                                        break; // Keep the offset for the next cycle.
                                    }
                                    *free -= bytes;
                                }
                                if let (Some(read), Some(key)) = (&sdk, &record_key) {
                                    let mut extra = self.identity_extra(&identity);
                                    extra
                                        .insert("sdkDiscardingLongLine".into(), Value::Bool(false));
                                    read.journal.mark(
                                        key,
                                        InputStatePatch {
                                            last_offset: Some(
                                                (offset + (accepted + raw.len()) as u64) as f64,
                                            ),
                                            extra: Some(Value::Object(extra)),
                                            ..Default::default()
                                        },
                                        1,
                                    );
                                }
                                entries.push(entry);
                            }
                            Ok(None) => {}
                            Err(err) => self.logger.warn(
                                "invalid session line",
                                Some(&string_meta(&[
                                    ("file", file_path.to_owned()),
                                    ("error", err),
                                ])),
                            ),
                        }
                    }
                    Err(err) => self.logger.warn(
                        "invalid session line",
                        Some(&string_meta(&[
                            ("file", file_path.to_owned()),
                            ("error", err.to_string()),
                        ])),
                    ),
                }
            }
            accepted += raw.len();
        }
        if accepted != 0 {
            self.state_store
                .set_offset(&state_key, (offset + accepted as u64) as f64);
        }
        Ok(SessionChunk {
            entries,
            remaining_budget: available,
        })
    }

    fn identity_extra(
        &self,
        identity: &crate::utils::file_identity::OpenedFileIdentity,
    ) -> Map<String, Value> {
        let mut extra = Map::new();
        extra.insert("inode".to_string(), Value::Number(identity.ino.into()));
        extra.insert("dev".to_string(), Value::Number(identity.dev.into()));
        if self.id == "hermes-agent-log" {
            extra.insert("sourceIdentity".into(), identity.checkpoint_key().into());
        }
        extra
    }

    fn store_identity(
        &self,
        state_key: &str,
        identity: &crate::utils::file_identity::OpenedFileIdentity,
    ) {
        self.state_store.update(
            state_key,
            InputStatePatch {
                extra: Some(Value::Object(self.identity_extra(identity))),
                ..InputStatePatch::default()
            },
        );
    }

    async fn diagnose_unreadable_path(&self, target_path: &str, kind: &str) {
        let warn_key = format!("{kind}:{target_path}");
        {
            let mut warned = self.warned.lock().expect("ownership warnings");
            if warned.iter().any(|existing| existing == &warn_key) {
                return;
            }
            if warned.len() >= OWNERSHIP_WARN_CAP {
                warned.pop_front();
            }
            warned.push_back(warn_key);
        }
        let owner_uid = owner_uid(Path::new(target_path));
        let daemon_uid = current_uid();
        let mut meta = Map::new();
        meta.insert("path".to_string(), Value::String(target_path.to_string()));
        meta.insert("kind".to_string(), Value::String(kind.to_string()));
        if let Some(uid) = owner_uid {
            meta.insert("ownerUid".to_string(), Value::Number(uid.into()));
        }
        if let Some(uid) = daemon_uid {
            meta.insert("daemonUid".to_string(), Value::Number(uid.into()));
        }
        let message = if daemon_uid.is_none() {
            format!(
                "ownership-mismatch: cannot read {kind} (EACCES); this platform exposes no process uid, so ensure the process writing agent events runs as the same user as this daemon"
            )
        } else if owner_uid.is_some() && owner_uid != daemon_uid {
            format!(
                "ownership-mismatch: cannot read {kind} (EACCES): owned by uid {}, but this daemon runs as uid {}. A process running as a different uid loaded the pilot plugin and writes event files this daemon cannot read. Fix: run every process that loads the plugin as uid {} (drop the privileges of the uid-{} process, e.g. via su or runAsUser)",
                owner_uid.unwrap_or(0),
                daemon_uid.unwrap_or(0),
                daemon_uid.unwrap_or(0),
                owner_uid.unwrap_or(0),
            )
        } else {
            format!(
                "ownership-mismatch: cannot read {kind} (EACCES) despite matching uid {}; check the surrounding directory permissions or security modules (SELinux/AppArmor/ACLs)",
                daemon_uid.unwrap_or(0)
            )
        };
        self.logger.warn(&message, Some(&meta));
    }
}

pub fn glob_match(pattern: &str, file_name: &str) -> bool {
    let mut source = String::from("^");
    let chars: Vec<char> = pattern.chars().collect();
    let mut index = 0;
    while index < chars.len() {
        let ch = chars[index];
        match ch {
            '*' => source.push_str(".*"),
            '?' => source.push('.'),
            '.' | '+' | '^' | '$' | '{' | '}' | '(' | ')' | '|' | '[' | ']' | '\\' => {
                source.push('\\');
                source.push(ch);
            }
            other => source.push(other),
        }
        index += 1;
    }
    source.push('$');
    Regex::new(&source)
        .map(|re| re.is_match(file_name))
        .unwrap_or(false)
}

pub fn is_unreadable_io(err: &std::io::Error) -> bool {
    err.kind() == std::io::ErrorKind::PermissionDenied || matches!(err.raw_os_error(), Some(1 | 13))
}

async fn open_session_file(
    path: &str,
) -> std::io::Result<(
    tokio::fs::File,
    crate::utils::file_identity::OpenedFileIdentity,
)> {
    let path = path.to_owned();
    let scope = crate::utils::source_access::current();
    tokio::task::spawn_blocking(move || {
        let mut options = std::fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
        }
        let file = if let Some(scope) = scope {
            struct Restore(Option<Arc<crate::utils::source_access::SourceScope>>);
            impl Drop for Restore {
                fn drop(&mut self) {
                    crate::utils::source_access::install(self.0.take());
                }
            }
            let _restore = Restore(crate::utils::source_access::current());
            crate::utils::source_access::install(Some(scope));
            crate::utils::source_access::open(&path)?
        } else {
            options.open(&path)?
        };
        let identity = crate::utils::file_identity::identity_from_open(&file)?;
        Ok((tokio::fs::File::from_std(file), identity))
    })
    .await
    .map_err(std::io::Error::other)?
}

fn owner_uid(path: &Path) -> Option<u32> {
    #[cfg(unix)]
    {
        let meta = std::fs::metadata(path).ok()?;
        Some(std::os::unix::fs::MetadataExt::uid(&meta))
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        None
    }
}

pub fn process_uid() -> Option<u32> {
    current_uid()
}

fn current_uid() -> Option<u32> {
    #[cfg(unix)]
    {
        extern "C" {
            fn getuid() -> u32;
        }
        Some(unsafe { getuid() })
    }
    #[cfg(not(unix))]
    {
        None
    }
}

pub fn entry_json(entry: &AgentActivityEntry) -> Value {
    serde_json::to_value(entry).unwrap_or(Value::Null)
}

pub fn object_field<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.get(key)
}

/// Test stores live entirely in memory until `save`. The path only matters when a cycle flushes.
pub fn memory_state_store(dir: &Path) -> Arc<StateStore> {
    Arc::new(StateStore::new(dir.join("input-state.json")))
}

pub fn positive_number(value: &Value) -> bool {
    value.as_f64().is_some_and(|number| number > 0.0)
}

#[cfg(test)]
#[path = "session_tail_identity_tests.rs"]
mod session_tail_identity_tests;
