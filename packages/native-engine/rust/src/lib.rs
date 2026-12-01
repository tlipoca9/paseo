mod errors;
mod git;
mod highlight;
mod ignore_rules;
mod watcher;

use crate::errors::{EngineError, EngineErrorCode};
use crate::git::{
    GitDiffMode, GitDiffOptions, GitLogOptions, GitStatusOptions, git_diff as run_git_diff,
    git_log as run_git_log, git_status as run_git_status,
};
use crate::highlight::{
    highlight_diff_lines as run_highlight_diff_lines, highlight_file as run_highlight_file,
};
use crate::watcher::{DeliverySink, FocusTier, SubscribeRequest, WatchDelivery, WatchManager};
use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use std::sync::Arc;

#[napi(object)]
pub struct NativeEngineInfo {
    pub name: String,
    pub napi_version: u32,
    pub platform: String,
    pub arch: String,
}

#[napi(object)]
pub struct NativeFileChangeJs {
    pub path: String,
    #[napi(js_name = "type")]
    pub change_type: String,
}

#[napi(object)]
pub struct NativeWatchDeliveryJs {
    pub subscription_id: u32,
    pub generation: f64,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub events: Vec<NativeFileChangeJs>,
}

#[napi(object)]
pub struct NativeSubscribeOptionsJs {
    pub directory: String,
    pub tier: Option<String>,
    pub ignore: Option<Vec<String>>,
    pub respect_gitignore: Option<bool>,
    pub prune_default_artifacts: Option<bool>,
    pub coalesce_window_ms: Option<u32>,
}

#[napi(object)]
pub struct NativeSubscribeResultJs {
    pub subscription_id: u32,
    pub generation: f64,
}

#[napi(object)]
pub struct NativeFocusTierCountsJs {
    pub focused: u32,
    pub warm: u32,
    pub cold: u32,
}

#[napi(object)]
pub struct NativeDiagnosticsJs {
    pub active_subscription_count: u32,
    pub native_handle_count: u32,
    pub native_tracked_file_count: u32,
    pub pending_event_count: u32,
    pub native_event_count: f64,
    pub coalesced_event_count: f64,
    pub delivered_event_count: f64,
    pub delivered_batch_count: f64,
    pub ignored_event_count: f64,
    pub observer_failure_count: f64,
    pub focus_tier_counts: NativeFocusTierCountsJs,
}

#[napi(object)]
pub struct NativeGitStatusOptionsJs {
    pub base_ref: Option<String>,
    pub include_untracked: Option<bool>,
    pub max_entries: Option<u32>,
}

#[napi(object)]
pub struct NativeGitAheadBehindJs {
    pub ahead: u32,
    pub behind: u32,
}

#[napi(object)]
pub struct NativeGitStatusEntryJs {
    pub path: String,
    pub old_path: Option<String>,
    pub index_status: Option<String>,
    pub worktree_status: Option<String>,
}

#[napi(object)]
pub struct NativeGitStatusJs {
    pub is_git: bool,
    pub repo_root: Option<String>,
    pub git_dir: Option<String>,
    pub common_dir: Option<String>,
    pub main_repo_root: Option<String>,
    pub head_sha: Option<String>,
    pub current_branch: Option<String>,
    pub is_detached: bool,
    pub upstream_ref: Option<String>,
    pub ahead_behind: Option<NativeGitAheadBehindJs>,
    pub base_ref: Option<String>,
    pub base_ahead_behind: Option<NativeGitAheadBehindJs>,
    pub remote_url: Option<String>,
    pub is_dirty: bool,
    pub has_unpushed_commits: bool,
    pub entries: Vec<NativeGitStatusEntryJs>,
}

#[napi(object)]
pub struct NativeGitLogOptionsJs {
    pub revision: Option<String>,
    pub exclude_revision: Option<String>,
    pub max_count: Option<u32>,
    pub include_files: Option<bool>,
}

#[napi(object)]
pub struct NativeGitCommitFileJs {
    pub path: String,
    pub old_path: Option<String>,
    pub status: String,
}

#[napi(object)]
pub struct NativeGitCommitJs {
    pub sha: String,
    pub short_sha: String,
    pub subject: String,
    pub body: String,
    pub author_name: String,
    pub author_email: String,
    pub author_timestamp: f64,
    pub author_date: String,
    pub parent_shas: Vec<String>,
    pub files: Vec<NativeGitCommitFileJs>,
}

#[napi(object)]
pub struct NativeGitDiffOptionsJs {
    pub mode: Option<String>,
    pub base_ref: Option<String>,
    pub head_ref: Option<String>,
    pub paths: Option<Vec<String>>,
    pub context_lines: Option<u32>,
    pub max_file_bytes: Option<u32>,
    pub include_untracked: Option<bool>,
}

#[napi(object)]
pub struct NativeGitDiffLineJs {
    #[napi(js_name = "type")]
    pub line_type: String,
    pub old_line_number: Option<u32>,
    pub new_line_number: Option<u32>,
    pub content: String,
}

#[napi(object)]
pub struct NativeGitDiffHunkJs {
    pub old_start: u32,
    pub old_count: u32,
    pub new_start: u32,
    pub new_count: u32,
    pub header: String,
    pub lines: Vec<NativeGitDiffLineJs>,
}

#[napi(object)]
pub struct NativeGitDiffFileJs {
    pub path: String,
    pub old_path: Option<String>,
    pub status: String,
    pub change: String,
    pub is_new: bool,
    pub is_deleted: bool,
    pub additions: u32,
    pub deletions: u32,
    pub hunks: Vec<NativeGitDiffHunkJs>,
}

#[napi(object)]
pub struct NativeGitDiffResultJs {
    pub files: Vec<NativeGitDiffFileJs>,
    pub total_additions: u32,
    pub total_deletions: u32,
}

#[napi(object)]
pub struct NativeHighlightFileOptionsJs {
    pub content: String,
    pub file_path: String,
    pub language: Option<String>,
}

#[napi(object)]
pub struct NativeHighlightFileResultJs {
    pub language: Option<String>,
    pub spans: Uint32Array,
}

#[napi(object)]
pub struct NativeHighlightDiffLinesOptionsJs {
    pub file_path: String,
    pub language: Option<String>,
    pub lines: Vec<String>,
    pub full_content: Option<String>,
    pub line_numbers: Option<Vec<u32>>,
}

#[napi(object)]
pub struct NativeHighlightDiffLinesResultJs {
    pub language: Option<String>,
    pub spans: Uint32Array,
    pub line_span_offsets: Uint32Array,
}

type WatchTsfn = ThreadsafeFunction<
    NativeWatchDeliveryJs,
    (),
    NativeWatchDeliveryJs,
    Status,
    false,
    true,
>;

struct TsfnDeliverySink {
    tsfn: WatchTsfn,
}

impl DeliverySink for TsfnDeliverySink {
    fn deliver(&self, delivery: WatchDelivery) {
        let (error_code, error_message) = match delivery.error {
            Some(err) => (Some(err.code.as_str().to_string()), Some(err.message)),
            None => (None, None),
        };
        let events = delivery
            .events
            .into_iter()
            .map(|event| NativeFileChangeJs {
                path: event.path,
                change_type: event.kind.as_str().to_string(),
            })
            .collect();
        let payload = NativeWatchDeliveryJs {
            subscription_id: delivery.subscription_id,
            generation: delivery.generation as f64,
            error_code,
            error_message,
            events,
        };
        let _ = self
            .tsfn
            .call(payload, ThreadsafeFunctionCallMode::NonBlocking);
    }
}

#[napi]
pub struct NativeEngineHandle {
    manager: Arc<WatchManager>,
}

#[napi]
impl NativeEngineHandle {
    #[napi(constructor)]
    pub fn new(callback: Function<NativeWatchDeliveryJs, ()>) -> Result<Self> {
        let tsfn: WatchTsfn = callback
            .build_threadsafe_function::<NativeWatchDeliveryJs>()
            .weak::<true>()
            .build()?;
        let sink = Arc::new(TsfnDeliverySink { tsfn });
        let manager = Arc::new(WatchManager::new(sink));
        Ok(Self { manager })
    }

    #[napi]
    pub async fn subscribe(
        &self,
        options: NativeSubscribeOptionsJs,
    ) -> Result<NativeSubscribeResultJs> {
        let tier = match options.tier.as_deref() {
            Some(raw) => FocusTier::parse(raw).map_err(napi::Error::from)?,
            None => FocusTier::Cold,
        };
        let request = SubscribeRequest {
            directory: options.directory,
            tier,
            ignore_paths: options.ignore.unwrap_or_default(),
            respect_gitignore: options.respect_gitignore.unwrap_or(true),
            prune_default_artifacts: options.prune_default_artifacts.unwrap_or(true),
            coalesce_window_ms: options.coalesce_window_ms.map(u64::from),
        };
        let manager = Arc::clone(&self.manager);
        let (subscription_id, generation) =
            tokio::task::spawn_blocking(move || manager.subscribe(request))
                .await
                .map_err(|err| {
                    EngineError::new(EngineErrorCode::WatcherError, err.to_string()).to_napi_error()
                })?
                .map_err(napi::Error::from)?;
        Ok(NativeSubscribeResultJs {
            subscription_id,
            generation: generation as f64,
        })
    }

    #[napi]
    pub async fn set_focus_tier(&self, subscription_id: u32, tier: String) -> Result<f64> {
        let parsed = FocusTier::parse(&tier).map_err(napi::Error::from)?;
        let manager = Arc::clone(&self.manager);
        let generation =
            tokio::task::spawn_blocking(move || manager.set_focus_tier(subscription_id, parsed))
                .await
                .map_err(|err| {
                    EngineError::new(EngineErrorCode::WatcherError, err.to_string()).to_napi_error()
                })?
                .map_err(napi::Error::from)?;
        Ok(generation as f64)
    }

    #[napi]
    pub async fn update_ignore(
        &self,
        subscription_id: u32,
        ignore_paths: Vec<String>,
    ) -> Result<f64> {
        let manager = Arc::clone(&self.manager);
        let generation = tokio::task::spawn_blocking(move || {
            manager.update_ignore(subscription_id, ignore_paths)
        })
        .await
        .map_err(|err| {
            EngineError::new(EngineErrorCode::WatcherError, err.to_string()).to_napi_error()
        })?
        .map_err(napi::Error::from)?;
        Ok(generation as f64)
    }

    #[napi]
    pub async fn unsubscribe(&self, subscription_id: u32) -> Result<()> {
        let manager = Arc::clone(&self.manager);
        tokio::task::spawn_blocking(move || manager.unsubscribe(subscription_id))
            .await
            .map_err(|err| {
                EngineError::new(EngineErrorCode::WatcherError, err.to_string()).to_napi_error()
            })?
            .map_err(napi::Error::from)
    }

    #[napi]
    pub fn get_diagnostics(&self) -> NativeDiagnosticsJs {
        let snap = self.manager.diagnostics();
        NativeDiagnosticsJs {
            active_subscription_count: snap.active_subscription_count as u32,
            native_handle_count: snap.native_handle_count as u32,
            native_tracked_file_count: snap.native_tracked_file_count as u32,
            pending_event_count: snap.pending_event_count as u32,
            native_event_count: snap.native_event_count as f64,
            coalesced_event_count: snap.coalesced_event_count as f64,
            delivered_event_count: snap.delivered_event_count as f64,
            delivered_batch_count: snap.delivered_batch_count as f64,
            ignored_event_count: snap.ignored_event_count as f64,
            observer_failure_count: snap.observer_failure_count as f64,
            focus_tier_counts: NativeFocusTierCountsJs {
                focused: snap.focused_count as u32,
                warm: snap.warm_count as u32,
                cold: snap.cold_count as u32,
            },
        }
    }

    #[napi]
    pub async fn close(&self) -> Result<()> {
        let manager = Arc::clone(&self.manager);
        tokio::task::spawn_blocking(move || manager.close())
            .await
            .map_err(|err| {
                EngineError::new(EngineErrorCode::WatcherError, err.to_string()).to_napi_error()
            })
    }
}

#[napi]
pub async fn git_status(
    cwd: String,
    options: Option<NativeGitStatusOptionsJs>,
) -> Result<NativeGitStatusJs> {
    let opts = GitStatusOptions {
        base_ref: options.as_ref().and_then(|o| o.base_ref.clone()),
        include_untracked: options
            .as_ref()
            .and_then(|o| o.include_untracked)
            .unwrap_or(true),
        max_entries: options
            .as_ref()
            .and_then(|o| o.max_entries)
            .map(|n| n as usize),
    };
    let out = tokio::task::spawn_blocking(move || run_git_status(&cwd, opts))
        .await
        .map_err(|err| {
            EngineError::new(EngineErrorCode::GitIoError, err.to_string()).to_napi_error()
        })?
        .map_err(napi::Error::from)?;

    Ok(NativeGitStatusJs {
        is_git: out.is_git,
        repo_root: out.repo_root,
        git_dir: out.git_dir,
        common_dir: out.common_dir,
        main_repo_root: out.main_repo_root,
        head_sha: out.head_sha,
        current_branch: out.current_branch,
        is_detached: out.is_detached,
        upstream_ref: out.upstream_ref,
        ahead_behind: out.ahead_behind.map(|ab| NativeGitAheadBehindJs {
            ahead: ab.ahead,
            behind: ab.behind,
        }),
        base_ref: out.base_ref,
        base_ahead_behind: out.base_ahead_behind.map(|ab| NativeGitAheadBehindJs {
            ahead: ab.ahead,
            behind: ab.behind,
        }),
        remote_url: out.remote_url,
        is_dirty: out.is_dirty,
        has_unpushed_commits: out.has_unpushed_commits,
        entries: out
            .entries
            .into_iter()
            .map(|e| NativeGitStatusEntryJs {
                path: e.path,
                old_path: e.old_path,
                index_status: e.index_status,
                worktree_status: e.worktree_status,
            })
            .collect(),
    })
}

#[napi]
pub async fn git_log(
    cwd: String,
    options: Option<NativeGitLogOptionsJs>,
) -> Result<Vec<NativeGitCommitJs>> {
    let mut opts = GitLogOptions::default();
    if let Some(raw) = options {
        opts.revision = raw.revision;
        opts.exclude_revision = raw.exclude_revision;
        if let Some(max_count) = raw.max_count {
            opts.max_count = max_count as usize;
        }
        if let Some(include_files) = raw.include_files {
            opts.include_files = include_files;
        }
    }

    let commits = tokio::task::spawn_blocking(move || run_git_log(&cwd, opts))
        .await
        .map_err(|err| {
            EngineError::new(EngineErrorCode::GitIoError, err.to_string()).to_napi_error()
        })?
        .map_err(napi::Error::from)?;

    Ok(commits
        .into_iter()
        .map(|c| NativeGitCommitJs {
            sha: c.sha,
            short_sha: c.short_sha,
            subject: c.subject,
            body: c.body,
            author_name: c.author_name,
            author_email: c.author_email,
            author_timestamp: c.author_timestamp as f64,
            author_date: c.author_date,
            parent_shas: c.parent_shas,
            files: c
                .files
                .into_iter()
                .map(|f| NativeGitCommitFileJs {
                    path: f.path,
                    old_path: f.old_path,
                    status: f.status,
                })
                .collect(),
        })
        .collect())
}

#[napi]
pub async fn git_diff(
    cwd: String,
    options: Option<NativeGitDiffOptionsJs>,
) -> Result<NativeGitDiffResultJs> {
    let mut opts = GitDiffOptions::default();
    if let Some(raw) = options {
        opts.mode = GitDiffMode::parse(raw.mode.as_deref()).map_err(napi::Error::from)?;
        opts.base_ref = raw.base_ref;
        opts.head_ref = raw.head_ref;
        if let Some(paths) = raw.paths {
            opts.paths = paths;
        }
        if let Some(context_lines) = raw.context_lines {
            opts.context_lines = context_lines as usize;
        }
        if let Some(max_file_bytes) = raw.max_file_bytes {
            opts.max_file_bytes = max_file_bytes as usize;
        }
        if let Some(include_untracked) = raw.include_untracked {
            opts.include_untracked = include_untracked;
        }
    }

    let diff = tokio::task::spawn_blocking(move || run_git_diff(&cwd, opts))
        .await
        .map_err(|err| {
            EngineError::new(EngineErrorCode::GitIoError, err.to_string()).to_napi_error()
        })?
        .map_err(napi::Error::from)?;

    Ok(NativeGitDiffResultJs {
        files: diff
            .files
            .into_iter()
            .map(|f| NativeGitDiffFileJs {
                path: f.path,
                old_path: f.old_path,
                status: f.status,
                change: f.change,
                is_new: f.is_new,
                is_deleted: f.is_deleted,
                additions: f.additions,
                deletions: f.deletions,
                hunks: f
                    .hunks
                    .into_iter()
                    .map(|h| NativeGitDiffHunkJs {
                        old_start: h.old_start,
                        old_count: h.old_count,
                        new_start: h.new_start,
                        new_count: h.new_count,
                        header: h.header,
                        lines: h
                            .lines
                            .into_iter()
                            .map(|l| NativeGitDiffLineJs {
                                line_type: l.line_type,
                                old_line_number: l.old_line_number,
                                new_line_number: l.new_line_number,
                                content: l.content,
                            })
                            .collect(),
                    })
                    .collect(),
            })
            .collect(),
        total_additions: diff.total_additions,
        total_deletions: diff.total_deletions,
    })
}

#[napi]
pub async fn highlight_file(
    options: NativeHighlightFileOptionsJs,
) -> Result<NativeHighlightFileResultJs> {
    let out = tokio::task::spawn_blocking(move || {
        run_highlight_file(
            &options.content,
            &options.file_path,
            options.language.as_deref(),
        )
    })
    .await
    .map_err(|err| {
        EngineError::new(EngineErrorCode::HighlightError, err.to_string()).to_napi_error()
    })?
    .map_err(napi::Error::from)?;

    Ok(NativeHighlightFileResultJs {
        language: out.language,
        spans: Uint32Array::new(out.spans),
    })
}

#[napi]
pub async fn highlight_diff_lines(
    options: NativeHighlightDiffLinesOptionsJs,
) -> Result<NativeHighlightDiffLinesResultJs> {
    let out = tokio::task::spawn_blocking(move || {
        run_highlight_diff_lines(
            &options.file_path,
            options.language.as_deref(),
            &options.lines,
            options.full_content.as_deref(),
            options.line_numbers.as_deref(),
        )
    })
    .await
    .map_err(|err| {
        EngineError::new(EngineErrorCode::HighlightError, err.to_string()).to_napi_error()
    })?
    .map_err(napi::Error::from)?;

    Ok(NativeHighlightDiffLinesResultJs {
        language: out.language,
        spans: Uint32Array::new(out.spans),
        line_span_offsets: Uint32Array::new(out.line_span_offsets),
    })
}

fn current_platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "windows") {
        "win32"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        std::env::consts::OS
    }
}

fn current_arch() -> &'static str {
    if cfg!(target_arch = "aarch64") {
        "arm64"
    } else if cfg!(target_arch = "x86_64") {
        "x64"
    } else {
        std::env::consts::ARCH
    }
}

#[napi]
pub fn get_engine_info() -> NativeEngineInfo {
    NativeEngineInfo {
        name: "paseo-native-engine".to_string(),
        napi_version: 9,
        platform: current_platform().to_string(),
        arch: current_arch().to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn engine_info_reports_napi_v9() {
        let info = get_engine_info();
        assert_eq!(info.name, "paseo-native-engine");
        assert_eq!(info.napi_version, 9);
    }
}
