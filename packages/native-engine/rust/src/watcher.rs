use crate::errors::{EngineError, EngineErrorCode};
use crate::ignore_rules::{
    GitMetadataRoots, IgnoreRules, is_relevant_warm_git_path, normalize_lexical,
    resolve_git_metadata_roots,
};
use crossbeam_channel::{Receiver, Sender, bounded, select, unbounded};
use notify::event::{CreateKind, ModifyKind, RemoveKind};
use notify::{Config, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

const EVENT_CHANNEL_CAPACITY: usize = 8_192;
const FSEVENT_LATENCY_MS: u64 = 15;
const DEFAULT_COALESCE_WINDOW_MS: u64 = 100;
const MAX_MOVED_DIR_WALK_ENTRIES: usize = 16_384;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FocusTier {
    Focused,
    Warm,
    Cold,
}

impl FocusTier {
    pub fn parse(raw: &str) -> Result<Self, EngineError> {
        match raw {
            "focused" => Ok(Self::Focused),
            "warm" => Ok(Self::Warm),
            "cold" => Ok(Self::Cold),
            other => Err(EngineError::new(
                EngineErrorCode::WatcherError,
                format!("Invalid focus tier: {other}"),
            )),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileChangeKind {
    Create,
    Update,
    Delete,
}

impl FileChangeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Create => "create",
            Self::Update => "update",
            Self::Delete => "delete",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileChangeEvent {
    pub path: String,
    pub kind: FileChangeKind,
}

#[derive(Debug, Clone)]
pub struct WatchDelivery {
    pub subscription_id: u32,
    pub generation: u64,
    pub error: Option<EngineError>,
    pub events: Vec<FileChangeEvent>,
}

pub trait DeliverySink: Send + Sync + 'static {
    fn deliver(&self, delivery: WatchDelivery);
}

#[derive(Debug, Clone)]
pub struct SubscribeRequest {
    pub directory: String,
    pub tier: FocusTier,
    pub ignore_paths: Vec<String>,
    pub respect_gitignore: bool,
    pub prune_default_artifacts: bool,
    pub coalesce_window_ms: Option<u64>,
}

#[derive(Debug, Clone, Default)]
pub struct WatchDiagnosticsSnapshot {
    pub active_subscription_count: u64,
    pub native_handle_count: u64,
    pub native_tracked_file_count: u64,
    pub pending_event_count: u64,
    pub native_event_count: u64,
    pub coalesced_event_count: u64,
    pub delivered_event_count: u64,
    pub delivered_batch_count: u64,
    pub ignored_event_count: u64,
    pub observer_failure_count: u64,
    pub focused_count: u64,
    pub warm_count: u64,
    pub cold_count: u64,
}

#[derive(Default)]
struct WatchMetrics {
    active_subscription_count: AtomicU64,
    native_handle_count: AtomicU64,
    pending_event_count: AtomicU64,
    native_event_count: AtomicU64,
    coalesced_event_count: AtomicU64,
    delivered_event_count: AtomicU64,
    delivered_batch_count: AtomicU64,
    ignored_event_count: AtomicU64,
    observer_failure_count: AtomicU64,
    focused_count: AtomicU64,
    warm_count: AtomicU64,
    cold_count: AtomicU64,
}

impl WatchMetrics {
    fn snapshot(&self) -> WatchDiagnosticsSnapshot {
        WatchDiagnosticsSnapshot {
            active_subscription_count: self.active_subscription_count.load(Ordering::Relaxed),
            native_handle_count: self.native_handle_count.load(Ordering::Relaxed),
            // Invariant: native engine never holds a JS or Rust file inventory table.
            native_tracked_file_count: 0,
            pending_event_count: self.pending_event_count.load(Ordering::Relaxed),
            native_event_count: self.native_event_count.load(Ordering::Relaxed),
            coalesced_event_count: self.coalesced_event_count.load(Ordering::Relaxed),
            delivered_event_count: self.delivered_event_count.load(Ordering::Relaxed),
            delivered_batch_count: self.delivered_batch_count.load(Ordering::Relaxed),
            ignored_event_count: self.ignored_event_count.load(Ordering::Relaxed),
            observer_failure_count: self.observer_failure_count.load(Ordering::Relaxed),
            focused_count: self.focused_count.load(Ordering::Relaxed),
            warm_count: self.warm_count.load(Ordering::Relaxed),
            cold_count: self.cold_count.load(Ordering::Relaxed),
        }
    }
}

struct RawFsEvent {
    sub_id: u32,
    result: notify::Result<Event>,
}

enum WatchCommand {
    Subscribe {
        request: SubscribeRequest,
        reply: Sender<Result<(u32, u64), EngineError>>,
    },
    SetFocusTier {
        sub_id: u32,
        tier: FocusTier,
        reply: Sender<Result<u64, EngineError>>,
    },
    UpdateIgnore {
        sub_id: u32,
        ignore_paths: Vec<String>,
        reply: Sender<Result<u64, EngineError>>,
    },
    Unsubscribe {
        sub_id: u32,
        reply: Sender<Result<(), EngineError>>,
    },
    Close {
        reply: Sender<()>,
    },
}

struct SubscriptionState {
    id: u32,
    caller_root: PathBuf,
    canonical_root: PathBuf,
    tier: FocusTier,
    generation: u64,
    respect_gitignore: bool,
    prune_default_artifacts: bool,
    ignore_rules: IgnoreRules,
    git_roots: Option<GitMetadataRoots>,
    watcher: Option<RecommendedWatcher>,
    coalesce_window: Duration,
    pending: HashMap<PathBuf, FileChangeKind>,
    first_pending_at: Option<Instant>,
}

impl SubscriptionState {
    fn has_active_handle(&self) -> bool {
        self.watcher.is_some()
    }
}

fn remap_to_caller_path(caller_root: &Path, canonical_root: &Path, canonical_path: &Path) -> String {
    if let Ok(rel) = canonical_path.strip_prefix(canonical_root) {
        return caller_root.join(rel).to_string_lossy().into_owned();
    }
    canonical_path.to_string_lossy().into_owned()
}

pub struct WatchManager {
    cmd_tx: Sender<WatchCommand>,
    metrics: Arc<WatchMetrics>,
    closed: AtomicBool,
    worker: std::sync::Mutex<Option<JoinHandle<()>>>,
}

impl WatchManager {
    pub fn new(sink: Arc<dyn DeliverySink>) -> Self {
        let (cmd_tx, cmd_rx) = unbounded::<WatchCommand>();
        let (event_tx, event_rx) = bounded::<RawFsEvent>(EVENT_CHANNEL_CAPACITY);
        let metrics = Arc::new(WatchMetrics::default());
        let worker_metrics = Arc::clone(&metrics);

        let handle = thread::Builder::new()
            .name("paseo-native-watcher".to_string())
            .spawn(move || {
                run_aggregator_loop(cmd_rx, event_tx, event_rx, sink, worker_metrics);
            })
            .expect("failed to spawn paseo-native-watcher thread");

        Self {
            cmd_tx,
            metrics,
            closed: AtomicBool::new(false),
            worker: std::sync::Mutex::new(Some(handle)),
        }
    }

    pub fn subscribe(&self, request: SubscribeRequest) -> Result<(u32, u64), EngineError> {
        self.ensure_open()?;
        let (reply_tx, reply_rx) = bounded(1);
        self.cmd_tx
            .send(WatchCommand::Subscribe {
                request,
                reply: reply_tx,
            })
            .map_err(|_| EngineError::new(EngineErrorCode::EngineClosed, "Watch engine closed"))?;
        reply_rx
            .recv()
            .map_err(|_| EngineError::new(EngineErrorCode::EngineClosed, "Watch engine closed"))?
    }

    pub fn set_focus_tier(&self, sub_id: u32, tier: FocusTier) -> Result<u64, EngineError> {
        self.ensure_open()?;
        let (reply_tx, reply_rx) = bounded(1);
        self.cmd_tx
            .send(WatchCommand::SetFocusTier {
                sub_id,
                tier,
                reply: reply_tx,
            })
            .map_err(|_| EngineError::new(EngineErrorCode::EngineClosed, "Watch engine closed"))?;
        reply_rx
            .recv()
            .map_err(|_| EngineError::new(EngineErrorCode::EngineClosed, "Watch engine closed"))?
    }

    pub fn update_ignore(&self, sub_id: u32, ignore_paths: Vec<String>) -> Result<u64, EngineError> {
        self.ensure_open()?;
        let (reply_tx, reply_rx) = bounded(1);
        self.cmd_tx
            .send(WatchCommand::UpdateIgnore {
                sub_id,
                ignore_paths,
                reply: reply_tx,
            })
            .map_err(|_| EngineError::new(EngineErrorCode::EngineClosed, "Watch engine closed"))?;
        reply_rx
            .recv()
            .map_err(|_| EngineError::new(EngineErrorCode::EngineClosed, "Watch engine closed"))?
    }

    pub fn unsubscribe(&self, sub_id: u32) -> Result<(), EngineError> {
        if self.closed.load(Ordering::Acquire) {
            return Ok(());
        }
        let (reply_tx, reply_rx) = bounded(1);
        if self
            .cmd_tx
            .send(WatchCommand::Unsubscribe {
                sub_id,
                reply: reply_tx,
            })
            .is_err()
        {
            return Ok(());
        }
        match reply_rx.recv() {
            Ok(result) => result,
            Err(_) => Ok(()),
        }
    }

    pub fn diagnostics(&self) -> WatchDiagnosticsSnapshot {
        self.metrics.snapshot()
    }

    pub fn close(&self) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        let (reply_tx, reply_rx) = bounded(1);
        if self
            .cmd_tx
            .send(WatchCommand::Close { reply: reply_tx })
            .is_ok()
        {
            let _ = reply_rx.recv();
        }
        if let Ok(mut guard) = self.worker.lock() {
            if let Some(handle) = guard.take() {
                let _ = handle.join();
            }
        }
    }

    fn ensure_open(&self) -> Result<(), EngineError> {
        if self.closed.load(Ordering::Acquire) {
            return Err(EngineError::new(
                EngineErrorCode::EngineClosed,
                "NativeWorkspaceEngine is closed",
            ));
        }
        Ok(())
    }
}

impl Drop for WatchManager {
    fn drop(&mut self) {
        self.close();
    }
}

fn run_aggregator_loop(
    cmd_rx: Receiver<WatchCommand>,
    event_tx: Sender<RawFsEvent>,
    event_rx: Receiver<RawFsEvent>,
    sink: Arc<dyn DeliverySink>,
    metrics: Arc<WatchMetrics>,
) {
    let mut subs: HashMap<u32, SubscriptionState> = HashMap::new();
    let mut next_id: u32 = 1;

    loop {
        let next_deadline = next_flush_deadline(&subs);
        let timeout_rx = next_deadline.map(|deadline| {
            let now = Instant::now();
            let wait = deadline.saturating_duration_since(now);
            crossbeam_channel::after(wait)
        });

        match timeout_rx {
            Some(timer_rx) => {
                select! {
                    recv(cmd_rx) -> cmd => {
                        match cmd {
                            Ok(cmd) => {
                                if !handle_command(cmd, &mut subs, &mut next_id, &event_tx, &event_rx, &sink, &metrics) {
                                    break;
                                }
                            }
                            Err(_) => break,
                        }
                    }
                    recv(event_rx) -> raw => {
                        if let Ok(raw) = raw {
                            handle_raw_event(raw, &mut subs, &sink, &metrics);
                        }
                    }
                    recv(timer_rx) -> _ => {
                        flush_due_subscriptions(&mut subs, &sink, &metrics);
                    }
                }
            }
            None => {
                select! {
                    recv(cmd_rx) -> cmd => {
                        match cmd {
                            Ok(cmd) => {
                                if !handle_command(cmd, &mut subs, &mut next_id, &event_tx, &event_rx, &sink, &metrics) {
                                    break;
                                }
                            }
                            Err(_) => break,
                        }
                    }
                    recv(event_rx) -> raw => {
                        if let Ok(raw) = raw {
                            handle_raw_event(raw, &mut subs, &sink, &metrics);
                        }
                    }
                }
            }
        }
    }

    // Drop every OS watcher handle before shutting down.
    subs.clear();
    sync_gauges(&subs, &metrics);
}

#[allow(clippy::too_many_arguments)]
fn handle_command(
    cmd: WatchCommand,
    subs: &mut HashMap<u32, SubscriptionState>,
    next_id: &mut u32,
    event_tx: &Sender<RawFsEvent>,
    event_rx: &Receiver<RawFsEvent>,
    sink: &Arc<dyn DeliverySink>,
    metrics: &Arc<WatchMetrics>,
) -> bool {
    match cmd {
        WatchCommand::Subscribe { request, reply } => {
            let result = create_subscription(*next_id, request, event_tx);
            match result {
                Ok(sub) => {
                    let id = sub.id;
                    let generation = sub.generation;
                    *next_id = next_id.wrapping_add(1).max(1);
                    subs.insert(id, sub);
                    sync_gauges(subs, metrics);
                    let _ = reply.send(Ok((id, generation)));
                }
                Err(err) => {
                    let _ = reply.send(Err(err));
                }
            }
            true
        }
        WatchCommand::SetFocusTier {
            sub_id,
            tier,
            reply,
        } => {
            drain_pending_channel(event_rx, subs, sink, metrics);
            let result = match subs.get_mut(&sub_id) {
                Some(sub) => {
                    let res = transition_subscription_tier(sub, tier, event_tx);
                    sync_gauges(subs, metrics);
                    res
                }
                None => Err(EngineError::new(
                    EngineErrorCode::WatcherError,
                    format!("Unknown subscription id: {sub_id}"),
                )),
            };
            let _ = reply.send(result);
            true
        }
        WatchCommand::UpdateIgnore {
            sub_id,
            ignore_paths,
            reply,
        } => {
            let result = match subs.get_mut(&sub_id) {
                Some(sub) => {
                    sub.ignore_rules = IgnoreRules::build(
                        sub.caller_root.clone(),
                        sub.canonical_root.clone(),
                        &ignore_paths,
                        sub.respect_gitignore,
                        sub.prune_default_artifacts,
                    );
                    sub.generation += 1;
                    let generation = sub.generation;

                    // Drain already-queued OS events so events emitted before the barrier
                    // are evaluated against the new ignore rules immediately.
                    let mut drained = Vec::new();
                    while let Ok(raw) = event_rx.try_recv() {
                        drained.push(raw);
                    }
                    for raw in drained {
                        handle_raw_event(raw, subs, sink, metrics);
                    }

                    if let Some(sub_mut) = subs.get_mut(&sub_id) {
                        prune_pending_with_rules(sub_mut, metrics);
                    }
                    sync_gauges(subs, metrics);
                    Ok(generation)
                }
                None => Ok(0),
            };
            let _ = reply.send(result);
            true
        }
        WatchCommand::Unsubscribe { sub_id, reply } => {
            // Removing the subscription drops its RecommendedWatcher immediately.
            subs.remove(&sub_id);
            let mut drained = Vec::new();
            while let Ok(raw) = event_rx.try_recv() {
                if raw.sub_id != sub_id {
                    drained.push(raw);
                }
            }
            for raw in drained {
                handle_raw_event(raw, subs, sink, metrics);
            }
            sync_gauges(subs, metrics);
            let _ = reply.send(Ok(()));
            true
        }
        WatchCommand::Close { reply } => {
            subs.clear();
            while event_rx.try_recv().is_ok() {}
            sync_gauges(subs, metrics);
            let _ = reply.send(());
            false
        }
    }
}

fn drain_pending_channel(
    event_rx: &Receiver<RawFsEvent>,
    subs: &mut HashMap<u32, SubscriptionState>,
    sink: &Arc<dyn DeliverySink>,
    metrics: &Arc<WatchMetrics>,
) {
    let mut drained = Vec::new();
    while let Ok(raw) = event_rx.try_recv() {
        drained.push(raw);
    }
    for raw in drained {
        handle_raw_event(raw, subs, sink, metrics);
    }
}

fn create_subscription(
    id: u32,
    request: SubscribeRequest,
    event_tx: &Sender<RawFsEvent>,
) -> Result<SubscriptionState, EngineError> {
    let caller_root = normalize_lexical(Path::new(&request.directory));
    let meta = fs::metadata(&caller_root).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            EngineError::new(
                EngineErrorCode::NotADirectory,
                format!("Directory does not exist: {}", request.directory),
            )
        } else {
            EngineError::from_io(err, "Failed to stat watch directory")
        }
    })?;

    if !meta.is_dir() {
        return Err(EngineError::new(
            EngineErrorCode::NotADirectory,
            format!("File observation requires a directory: {}", request.directory),
        ));
    }

    // Verify directory is readable so permission-denied errors surface cleanly on subscribe.
    fs::read_dir(&caller_root)
        .map_err(|err| EngineError::from_io(err, "Failed to open watch directory"))?;

    let canonical_root = fs::canonicalize(&caller_root)
        .map_err(|err| EngineError::from_io(err, "Failed to canonicalize watch directory"))?;

    let ignore_rules = IgnoreRules::build(
        caller_root.clone(),
        canonical_root.clone(),
        &request.ignore_paths,
        request.respect_gitignore,
        request.prune_default_artifacts,
    );
    let git_roots = resolve_git_metadata_roots(&canonical_root);
    let coalesce_window = Duration::from_millis(
        request
            .coalesce_window_ms
            .unwrap_or(DEFAULT_COALESCE_WINDOW_MS)
            .max(1),
    );

    let mut sub = SubscriptionState {
        id,
        caller_root,
        canonical_root,
        tier: FocusTier::Cold,
        generation: 1,
        respect_gitignore: request.respect_gitignore,
        prune_default_artifacts: request.prune_default_artifacts,
        ignore_rules,
        git_roots,
        watcher: None,
        coalesce_window,
        pending: HashMap::new(),
        first_pending_at: None,
    };

    if request.tier != FocusTier::Cold {
        transition_subscription_tier(&mut sub, request.tier, event_tx)?;
    }

    Ok(sub)
}

fn transition_subscription_tier(
    sub: &mut SubscriptionState,
    next_tier: FocusTier,
    event_tx: &Sender<RawFsEvent>,
) -> Result<u64, EngineError> {
    if sub.tier == next_tier && (next_tier == FocusTier::Cold || sub.watcher.is_some()) {
        return Ok(sub.generation);
    }

    // Tear down any existing native FSEvents watcher before switching tiers.
    sub.watcher = None;
    sub.pending.clear();
    sub.first_pending_at = None;
    sub.generation += 1;

    match next_tier {
        FocusTier::Cold => {
            sub.tier = FocusTier::Cold;
            Ok(sub.generation)
        }
        FocusTier::Warm => {
            sub.git_roots = resolve_git_metadata_roots(&sub.canonical_root);
            if let Some(ref git_roots) = sub.git_roots {
                let mut watcher = build_fsevent_watcher(sub.id, event_tx)?;
                watcher
                    .watch(&git_roots.worktree_git_dir, RecursiveMode::Recursive)
                    .map_err(map_notify_error)?;
                if let Some(ref common_dir) = git_roots.common_git_dir {
                    watcher
                        .watch(common_dir, RecursiveMode::Recursive)
                        .map_err(map_notify_error)?;
                }
                sub.watcher = Some(watcher);
            }
            sub.tier = FocusTier::Warm;
            Ok(sub.generation)
        }
        FocusTier::Focused => {
            // Re-verify root exists & is readable when promoting to focused.
            if let Err(err) = fs::read_dir(&sub.canonical_root) {
                if err.kind() != std::io::ErrorKind::NotFound {
                    return Err(EngineError::from_io(
                        err,
                        "Failed to open focused watch directory",
                    ));
                }
            }
            let mut watcher = build_fsevent_watcher(sub.id, event_tx)?;
            if sub.canonical_root.is_dir() {
                watcher
                    .watch(&sub.canonical_root, RecursiveMode::Recursive)
                    .map_err(map_notify_error)?;
            }
            sub.watcher = Some(watcher);
            sub.tier = FocusTier::Focused;
            Ok(sub.generation)
        }
    }
}

fn build_fsevent_watcher(
    sub_id: u32,
    event_tx: &Sender<RawFsEvent>,
) -> Result<RecommendedWatcher, EngineError> {
    let tx = event_tx.clone();
    let config = Config::default().with_fsevent_latency(Duration::from_millis(FSEVENT_LATENCY_MS));
    RecommendedWatcher::new(
        move |res| {
            // Non-blocking send on bounded channel protects native memory under storms.
            let _ = tx.try_send(RawFsEvent {
                sub_id,
                result: res,
            });
        },
        config,
    )
    .map_err(map_notify_error)
}

fn map_notify_error(err: notify::Error) -> EngineError {
    match err.kind {
        notify::ErrorKind::Io(io_err) => EngineError::from_io(io_err, "Native FSEvents error"),
        notify::ErrorKind::MaxFilesWatch => {
            EngineError::new(EngineErrorCode::HandleLimit, err.to_string())
        }
        notify::ErrorKind::PathNotFound => {
            EngineError::new(EngineErrorCode::NotADirectory, err.to_string())
        }
        _ => EngineError::new(EngineErrorCode::WatcherError, err.to_string()),
    }
}

fn handle_raw_event(
    raw: RawFsEvent,
    subs: &mut HashMap<u32, SubscriptionState>,
    sink: &Arc<dyn DeliverySink>,
    metrics: &Arc<WatchMetrics>,
) {
    let Some(sub) = subs.get_mut(&raw.sub_id) else {
        return;
    };
    if sub.tier == FocusTier::Cold {
        return;
    }

    match raw.result {
        Ok(event) => {
            metrics.native_event_count.fetch_add(1, Ordering::Relaxed);
            process_notify_event(sub, event, metrics);
            sync_pending_gauge(subs, metrics);
        }
        Err(err) => {
            // Root disappearance during archive/removal is benign; ignore silently.
            if matches!(err.kind, notify::ErrorKind::PathNotFound) {
                return;
            }
            if let notify::ErrorKind::Io(ref io_err) = err.kind {
                if io_err.kind() == std::io::ErrorKind::NotFound {
                    return;
                }
            }
            metrics
                .observer_failure_count
                .fetch_add(1, Ordering::Relaxed);
            sink.deliver(WatchDelivery {
                subscription_id: sub.id,
                generation: sub.generation,
                error: Some(map_notify_error(err)),
                events: Vec::new(),
            });
        }
    }
}

fn process_notify_event(sub: &mut SubscriptionState, event: Event, metrics: &Arc<WatchMetrics>) {
    if matches!(event.kind, EventKind::Access(_)) {
        return;
    }

    // macOS FSEvents sets MustScanSubDirs / UserDropped / KernelDropped (`Flag::Rescan`) when
    // a high-rate burst overflows the kernel delivery buffer. Recover by walking only the
    // affected directory (or watched root) with IgnoreRules pruning — no persistent inventory.
    if event.need_rescan() {
        handle_rescan_event(sub, &event.paths, metrics);
        return;
    }

    for path in event.paths {
        let canonical_path = normalize_lexical(&path);

        // Ignore events targeting the watched root itself (e.g. root deleted or metadata touch).
        if canonical_path == sub.canonical_root {
            continue;
        }

        if sub.tier == FocusTier::Warm {
            let relevant = sub
                .git_roots
                .as_ref()
                .is_some_and(|roots| is_relevant_warm_git_path(roots, &canonical_path));
            if !relevant {
                metrics.ignored_event_count.fetch_add(1, Ordering::Relaxed);
                continue;
            }
            let kind = classify_change_kind(&event.kind, &canonical_path);
            enqueue_change(sub, canonical_path, kind, metrics);
            continue;
        }

        // Focused tier: reload `.gitignore` matcher if `.gitignore` or `.git/info/exclude` changed.
        if is_gitignore_config_path(&canonical_path) {
            sub.ignore_rules.reload_gitignore();
        }

        let meta = fs::symlink_metadata(&canonical_path).ok();
        let is_dir = meta.as_ref().is_some_and(|m| m.is_dir());

        if sub.ignore_rules.is_ignored(&canonical_path, is_dir) {
            metrics.ignored_event_count.fetch_add(1, Ordering::Relaxed);
            continue;
        }

        // When a directory is renamed or created into the watched root (e.g. moving a populated
        // folder into the workspace), walk only that newly-appeared directory with ignore pruning
        // so its pre-existing files are emitted without maintaining any global file inventory.
        if is_dir {
            if is_directory_appearance_event(&event.kind) {
                emit_moved_directory_files(sub, &canonical_path, metrics);
            }
            continue;
        }

        let kind = classify_change_kind_with_meta(&event.kind, meta.is_some());
        enqueue_change(sub, canonical_path, kind, metrics);
    }
}

fn handle_rescan_event(
    sub: &mut SubscriptionState,
    paths: &[PathBuf],
    metrics: &Arc<WatchMetrics>,
) {
    match sub.tier {
        FocusTier::Cold => {}
        FocusTier::Warm => {
            if let Some(ref git_roots) = sub.git_roots {
                let head_path = git_roots.worktree_git_dir.join("HEAD");
                if head_path.exists() {
                    enqueue_change(sub, head_path, FileChangeKind::Update, metrics);
                }
            }
        }
        FocusTier::Focused => {
            let mut dirs_to_scan: Vec<PathBuf> = Vec::new();
            for raw in paths {
                let canonical = normalize_lexical(raw);
                let target = if canonical.starts_with(&sub.canonical_root) && canonical.is_dir() {
                    canonical
                } else {
                    sub.canonical_root.clone()
                };
                if !dirs_to_scan.contains(&target) {
                    dirs_to_scan.push(target);
                }
            }
            if dirs_to_scan.is_empty() {
                dirs_to_scan.push(sub.canonical_root.clone());
            }
            for dir in dirs_to_scan {
                if dir != sub.canonical_root && sub.ignore_rules.is_ignored(&dir, true) {
                    metrics.ignored_event_count.fetch_add(1, Ordering::Relaxed);
                    continue;
                }
                emit_moved_directory_files(sub, &dir, metrics);
            }
        }
    }
}

fn is_gitignore_config_path(path: &Path) -> bool {
    if path.file_name().and_then(|n| n.to_str()) == Some(".gitignore") {
        return true;
    }
    path.ends_with(Path::new("info").join("exclude"))
}

fn is_directory_appearance_event(kind: &EventKind) -> bool {
    matches!(
        kind,
        EventKind::Create(CreateKind::Folder | CreateKind::Any)
            | EventKind::Modify(ModifyKind::Name(_))
    )
}

fn emit_moved_directory_files(
    sub: &mut SubscriptionState,
    dir: &Path,
    metrics: &Arc<WatchMetrics>,
) {
    let mut queue = VecDeque::new();
    queue.push_back(dir.to_path_buf());
    let mut visited = 0usize;

    while let Some(current) = queue.pop_front() {
        let Ok(entries) = fs::read_dir(&current) else {
            continue;
        };
        for entry in entries.flatten() {
            if visited >= MAX_MOVED_DIR_WALK_ENTRIES {
                return;
            }
            visited += 1;
            let entry_path = normalize_lexical(&entry.path());
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            let is_dir = ft.is_dir();
            if sub.ignore_rules.is_ignored(&entry_path, is_dir) {
                metrics.ignored_event_count.fetch_add(1, Ordering::Relaxed);
                continue;
            }
            if is_dir {
                queue.push_back(entry_path);
            } else {
                enqueue_change(sub, entry_path, FileChangeKind::Create, metrics);
            }
        }
    }
}

fn classify_change_kind(kind: &EventKind, path: &Path) -> FileChangeKind {
    let exists = fs::symlink_metadata(path).is_ok();
    classify_change_kind_with_meta(kind, exists)
}

fn classify_change_kind_with_meta(kind: &EventKind, exists: bool) -> FileChangeKind {
    if !exists {
        return FileChangeKind::Delete;
    }
    match kind {
        EventKind::Create(_) => FileChangeKind::Create,
        EventKind::Remove(RemoveKind::File | RemoveKind::Folder | RemoveKind::Any) => {
            FileChangeKind::Delete
        }
        _ => FileChangeKind::Update,
    }
}

pub fn merge_change_kind(
    previous: Option<FileChangeKind>,
    next: FileChangeKind,
) -> FileChangeKind {
    match (previous, next) {
        (None, next) => next,
        (Some(FileChangeKind::Create), FileChangeKind::Update) => FileChangeKind::Create,
        (Some(FileChangeKind::Create), FileChangeKind::Create) => FileChangeKind::Create,
        (Some(FileChangeKind::Delete), FileChangeKind::Create) => FileChangeKind::Update,
        (Some(FileChangeKind::Delete), FileChangeKind::Update) => FileChangeKind::Update,
        (Some(_), FileChangeKind::Delete) => FileChangeKind::Delete,
        (Some(FileChangeKind::Update), FileChangeKind::Create) => FileChangeKind::Update,
        (Some(FileChangeKind::Update), FileChangeKind::Update) => FileChangeKind::Update,
    }
}

fn enqueue_change(
    sub: &mut SubscriptionState,
    canonical_path: PathBuf,
    kind: FileChangeKind,
    metrics: &Arc<WatchMetrics>,
) {
    let prev = sub.pending.get(&canonical_path).copied();
    if prev.is_some() {
        metrics
            .coalesced_event_count
            .fetch_add(1, Ordering::Relaxed);
    }
    let merged = merge_change_kind(prev, kind);
    sub.pending.insert(canonical_path, merged);
    if sub.first_pending_at.is_none() {
        sub.first_pending_at = Some(Instant::now());
    }
}

fn prune_pending_with_rules(sub: &mut SubscriptionState, metrics: &Arc<WatchMetrics>) {
    let mut dropped = 0u64;
    sub.pending.retain(|path, _| {
        let is_dir = fs::symlink_metadata(path).is_ok_and(|m| m.is_dir());
        if sub.ignore_rules.is_ignored(path, is_dir) {
            dropped += 1;
            false
        } else {
            true
        }
    });
    if dropped > 0 {
        metrics
            .ignored_event_count
            .fetch_add(dropped, Ordering::Relaxed);
    }
    if sub.pending.is_empty() {
        sub.first_pending_at = None;
    }
}

fn next_flush_deadline(subs: &HashMap<u32, SubscriptionState>) -> Option<Instant> {
    subs.values()
        .filter_map(|sub| sub.first_pending_at.map(|t| t + sub.coalesce_window))
        .min()
}

fn flush_due_subscriptions(
    subs: &mut HashMap<u32, SubscriptionState>,
    sink: &Arc<dyn DeliverySink>,
    metrics: &Arc<WatchMetrics>,
) {
    let now = Instant::now();
    for sub in subs.values_mut() {
        let Some(started) = sub.first_pending_at else {
            continue;
        };
        if now.saturating_duration_since(started) < sub.coalesce_window {
            continue;
        }
        sub.first_pending_at = None;
        if sub.pending.is_empty() {
            continue;
        }
        let caller_root = sub.caller_root.clone();
        let canonical_root = sub.canonical_root.clone();
        let mut events: Vec<FileChangeEvent> = sub
            .pending
            .drain()
            .map(|(path, kind)| FileChangeEvent {
                path: remap_to_caller_path(&caller_root, &canonical_root, &path),
                kind,
            })
            .collect();
        events.sort_by(|a, b| a.path.cmp(&b.path));
        let count = events.len() as u64;
        metrics
            .delivered_event_count
            .fetch_add(count, Ordering::Relaxed);
        metrics
            .delivered_batch_count
            .fetch_add(1, Ordering::Relaxed);
        sink.deliver(WatchDelivery {
            subscription_id: sub.id,
            generation: sub.generation,
            error: None,
            events,
        });
    }
    sync_pending_gauge(subs, metrics);
}

fn sync_pending_gauge(subs: &HashMap<u32, SubscriptionState>, metrics: &Arc<WatchMetrics>) {
    let pending: u64 = subs.values().map(|sub| sub.pending.len() as u64).sum();
    metrics
        .pending_event_count
        .store(pending, Ordering::Relaxed);
}

fn sync_gauges(subs: &HashMap<u32, SubscriptionState>, metrics: &Arc<WatchMetrics>) {
    let mut handles = 0u64;
    let mut focused = 0u64;
    let mut warm = 0u64;
    let mut cold = 0u64;
    let mut pending = 0u64;

    for sub in subs.values() {
        if sub.has_active_handle() {
            handles += 1;
        }
        match sub.tier {
            FocusTier::Focused => focused += 1,
            FocusTier::Warm => warm += 1,
            FocusTier::Cold => cold += 1,
        }
        pending += sub.pending.len() as u64;
    }

    metrics
        .active_subscription_count
        .store(subs.len() as u64, Ordering::Relaxed);
    metrics
        .native_handle_count
        .store(handles, Ordering::Relaxed);
    metrics.focused_count.store(focused, Ordering::Relaxed);
    metrics.warm_count.store(warm, Ordering::Relaxed);
    metrics.cold_count.store(cold, Ordering::Relaxed);
    metrics
        .pending_event_count
        .store(pending, Ordering::Relaxed);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct RecordingSink {
        deliveries: Mutex<Vec<WatchDelivery>>,
    }

    impl RecordingSink {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                deliveries: Mutex::new(Vec::new()),
            })
        }

        fn events(&self) -> Vec<FileChangeEvent> {
            self.deliveries
                .lock()
                .unwrap()
                .iter()
                .flat_map(|d| d.events.iter().cloned())
                .collect()
        }
    }

    impl DeliverySink for RecordingSink {
        fn deliver(&self, delivery: WatchDelivery) {
            self.deliveries.lock().unwrap().push(delivery);
        }
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("paseo-watcher-rust-{tag}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn merge_change_kind_follows_coalescing_rules() {
        assert_eq!(
            merge_change_kind(None, FileChangeKind::Create),
            FileChangeKind::Create
        );
        assert_eq!(
            merge_change_kind(Some(FileChangeKind::Create), FileChangeKind::Update),
            FileChangeKind::Create
        );
        assert_eq!(
            merge_change_kind(Some(FileChangeKind::Delete), FileChangeKind::Create),
            FileChangeKind::Update
        );
        assert_eq!(
            merge_change_kind(Some(FileChangeKind::Update), FileChangeKind::Delete),
            FileChangeKind::Delete
        );
    }

    #[test]
    fn cold_tier_holds_zero_handles_and_zero_tracked_files() {
        let dir = temp_dir("cold");
        let sink = RecordingSink::new();
        let manager = WatchManager::new(sink.clone());

        let (sub_id, _gen) = manager
            .subscribe(SubscribeRequest {
                directory: dir.to_string_lossy().into_owned(),
                tier: FocusTier::Cold,
                ignore_paths: vec![],
                respect_gitignore: true,
                prune_default_artifacts: true,
                coalesce_window_ms: Some(50),
            })
            .unwrap();

        let diag = manager.diagnostics();
        assert_eq!(diag.active_subscription_count, 1);
        assert_eq!(diag.native_handle_count, 0);
        assert_eq!(diag.native_tracked_file_count, 0);
        assert_eq!(diag.cold_count, 1);

        manager.unsubscribe(sub_id).unwrap();
        manager.close();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn focused_tier_delivers_coalesced_events_and_respects_unsubscribe_barrier() {
        let dir = temp_dir("focused");
        let sink = RecordingSink::new();
        let manager = WatchManager::new(sink.clone());

        let (sub_id, _gen) = manager
            .subscribe(SubscribeRequest {
                directory: dir.to_string_lossy().into_owned(),
                tier: FocusTier::Focused,
                ignore_paths: vec![],
                respect_gitignore: true,
                prune_default_artifacts: true,
                coalesce_window_ms: Some(50),
            })
            .unwrap();

        let diag = manager.diagnostics();
        assert_eq!(diag.native_handle_count, 1);
        assert_eq!(diag.native_tracked_file_count, 0);

        let file = dir.join("hello.txt");
        for i in 0..5 {
            fs::write(&file, format!("content-{i}")).unwrap();
        }

        let deadline = Instant::now() + Duration::from_secs(3);
        let expected_path = file.to_string_lossy().into_owned();
        while Instant::now() < deadline {
            if sink.events().iter().any(|e| e.path == expected_path) {
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }

        assert!(
            sink.events().iter().any(|e| e.path == expected_path),
            "expected event for {expected_path}, got {:?}",
            sink.events()
        );

        manager.unsubscribe(sub_id).unwrap();
        let count_after_unsub = sink.events().len();
        fs::write(dir.join("after.txt"), "nope").unwrap();
        thread::sleep(Duration::from_millis(120));
        assert_eq!(sink.events().len(), count_after_unsub);

        manager.close();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn focused_tier_recovers_all_files_on_fsevents_rescan_burst() {
        let dir = temp_dir("rescan-burst");
        let ignored = dir.join("generated");
        fs::create_dir_all(&ignored).unwrap();
        let sink = RecordingSink::new();
        let manager = WatchManager::new(sink.clone());

        let (sub_id, _gen) = manager
            .subscribe(SubscribeRequest {
                directory: dir.to_string_lossy().into_owned(),
                tier: FocusTier::Focused,
                ignore_paths: vec![ignored.to_string_lossy().into_owned()],
                respect_gitignore: true,
                prune_default_artifacts: true,
                coalesce_window_ms: Some(50),
            })
            .unwrap();

        for i in 0..100 {
            fs::write(ignored.join(format!("ignored-{i}.txt")), format!("{i}")).unwrap();
        }
        let expected: std::collections::HashSet<String> = (0..1_000)
            .map(|i| {
                let p = dir.join(format!("outside-{i}.txt"));
                fs::write(&p, format!("{i}")).unwrap();
                p.to_string_lossy().into_owned()
            })
            .collect();

        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            let delivered: std::collections::HashSet<String> =
                sink.events().into_iter().map(|e| e.path).collect();
            if expected.is_subset(&delivered) {
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }

        let delivered: std::collections::HashSet<String> =
            sink.events().into_iter().map(|e| e.path).collect();
        let missing: Vec<&String> = expected.difference(&delivered).collect();
        assert!(missing.is_empty(), "missing {} paths", missing.len());
        let ignored_prefix = ignored.to_string_lossy().into_owned();
        assert!(
            !delivered.iter().any(|p| p.starts_with(&ignored_prefix)),
            "ignored directory paths must not be delivered"
        );
        assert_eq!(manager.diagnostics().native_tracked_file_count, 0);

        manager.unsubscribe(sub_id).unwrap();
        manager.close();
        let _ = fs::remove_dir_all(&dir);
    }
}
