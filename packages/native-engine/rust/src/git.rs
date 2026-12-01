use crate::errors::{EngineError, EngineErrorCode};
use gix::bstr::{BStr, BString, ByteSlice};
use gix::object::tree::diff::ChangeDetached;
use gix::revision::walk::Sorting;
use gix::status::{Item as StatusItem, UntrackedFiles};
use gix::traverse::commit::simple::CommitTimeOrder;
use imara_diff::{Algorithm, Diff, InternedInput};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

const DEFAULT_LOG_MAX_COUNT: usize = 50;
const DEFAULT_DIFF_CONTEXT_LINES: usize = 3;
const DEFAULT_MAX_DIFF_FILE_BYTES: usize = 1024 * 1024;
const BINARY_PROBE_BYTES: usize = 8_000;

#[derive(Debug, Clone)]
pub struct GitAheadBehind {
    pub ahead: u32,
    pub behind: u32,
}

#[derive(Debug, Clone)]
pub struct GitStatusEntry {
    pub path: String,
    pub old_path: Option<String>,
    pub index_status: Option<String>,
    pub worktree_status: Option<String>,
}

#[derive(Debug, Clone)]
pub struct GitStatusOutput {
    pub is_git: bool,
    pub repo_root: Option<String>,
    pub git_dir: Option<String>,
    pub common_dir: Option<String>,
    pub main_repo_root: Option<String>,
    pub head_sha: Option<String>,
    pub current_branch: Option<String>,
    pub is_detached: bool,
    pub upstream_ref: Option<String>,
    pub ahead_behind: Option<GitAheadBehind>,
    pub base_ref: Option<String>,
    pub base_ahead_behind: Option<GitAheadBehind>,
    pub remote_url: Option<String>,
    pub is_dirty: bool,
    pub has_unpushed_commits: bool,
    pub entries: Vec<GitStatusEntry>,
}

#[derive(Debug, Clone, Default)]
pub struct GitStatusOptions {
    pub base_ref: Option<String>,
    pub include_untracked: bool,
    pub max_entries: Option<usize>,
}

#[derive(Debug, Clone)]
pub struct GitCommitFile {
    pub path: String,
    pub old_path: Option<String>,
    pub status: String,
}

#[derive(Debug, Clone)]
pub struct GitCommitOutput {
    pub sha: String,
    pub short_sha: String,
    pub subject: String,
    pub body: String,
    pub author_name: String,
    pub author_email: String,
    pub author_timestamp: i64,
    pub author_date: String,
    pub parent_shas: Vec<String>,
    pub files: Vec<GitCommitFile>,
}

#[derive(Debug, Clone)]
pub struct GitLogOptions {
    pub revision: Option<String>,
    pub exclude_revision: Option<String>,
    pub max_count: usize,
    pub include_files: bool,
}

impl Default for GitLogOptions {
    fn default() -> Self {
        Self {
            revision: None,
            exclude_revision: None,
            max_count: DEFAULT_LOG_MAX_COUNT,
            include_files: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GitDiffMode {
    Uncommitted,
    Staged,
    Unstaged,
    Range,
}

impl GitDiffMode {
    pub fn parse(raw: Option<&str>) -> Result<Self, EngineError> {
        match raw.unwrap_or("uncommitted") {
            "uncommitted" => Ok(Self::Uncommitted),
            "staged" => Ok(Self::Staged),
            "unstaged" => Ok(Self::Unstaged),
            "range" => Ok(Self::Range),
            other => Err(EngineError::new(
                EngineErrorCode::GitInvalidRevision,
                format!("Invalid git diff mode: {other}"),
            )),
        }
    }
}

#[derive(Debug, Clone)]
pub struct GitDiffOptions {
    pub mode: GitDiffMode,
    pub base_ref: Option<String>,
    pub head_ref: Option<String>,
    pub paths: Vec<String>,
    pub context_lines: usize,
    pub max_file_bytes: usize,
    pub include_untracked: bool,
}

impl Default for GitDiffOptions {
    fn default() -> Self {
        Self {
            mode: GitDiffMode::Uncommitted,
            base_ref: None,
            head_ref: None,
            paths: Vec::new(),
            context_lines: DEFAULT_DIFF_CONTEXT_LINES,
            max_file_bytes: DEFAULT_MAX_DIFF_FILE_BYTES,
            include_untracked: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitDiffLine {
    pub line_type: String,
    pub old_line_number: Option<u32>,
    pub new_line_number: Option<u32>,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitDiffHunk {
    pub old_start: u32,
    pub old_count: u32,
    pub new_start: u32,
    pub new_count: u32,
    pub header: String,
    pub lines: Vec<GitDiffLine>,
}

#[derive(Debug, Clone)]
pub struct GitDiffFile {
    pub path: String,
    pub old_path: Option<String>,
    pub status: String,
    pub change: String,
    pub is_new: bool,
    pub is_deleted: bool,
    pub additions: u32,
    pub deletions: u32,
    pub hunks: Vec<GitDiffHunk>,
}

#[derive(Debug, Clone)]
pub struct GitDiffOutput {
    pub files: Vec<GitDiffFile>,
    pub total_additions: u32,
    pub total_deletions: u32,
}

struct DiscoveredGitLayout {
    worktree_root: Option<PathBuf>,
    git_dir: PathBuf,
    common_dir: PathBuf,
}

fn find_git_layout(start: &Path) -> Option<DiscoveredGitLayout> {
    let mut cursor = fs::canonicalize(start).unwrap_or_else(|_| start.to_path_buf());
    loop {
        let dot_git = cursor.join(".git");
        if let Ok(meta) = fs::symlink_metadata(&dot_git) {
            if meta.is_dir() {
                let git_dir = fs::canonicalize(&dot_git).unwrap_or(dot_git);
                return Some(DiscoveredGitLayout {
                    worktree_root: Some(cursor),
                    common_dir: git_dir.clone(),
                    git_dir,
                });
            }
            if meta.is_file() {
                if let Ok(raw) = fs::read_to_string(&dot_git) {
                    if let Some(line) = raw.lines().find_map(|l| l.trim().strip_prefix("gitdir:")) {
                        let raw_dir = PathBuf::from(line.trim());
                        let abs_dir = if raw_dir.is_absolute() {
                            raw_dir
                        } else {
                            cursor.join(raw_dir)
                        };
                        let git_dir = fs::canonicalize(&abs_dir).unwrap_or(abs_dir);
                        let common_dir = fs::read_to_string(git_dir.join("commondir"))
                            .ok()
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty())
                            .map(|rel| {
                                let p = git_dir.join(rel);
                                fs::canonicalize(&p).unwrap_or(p)
                            })
                            .unwrap_or_else(|| git_dir.clone());
                        return Some(DiscoveredGitLayout {
                            worktree_root: Some(cursor),
                            git_dir,
                            common_dir,
                        });
                    }
                }
            }
        }
        // Bare repo check
        if cursor.join("HEAD").is_file()
            && cursor.join("objects").is_dir()
            && cursor.join("refs").is_dir()
        {
            return Some(DiscoveredGitLayout {
                worktree_root: None,
                common_dir: cursor.clone(),
                git_dir: cursor,
            });
        }
        if !cursor.pop() {
            return None;
        }
    }
}

/// Inspect repository config, `.gitattributes`, and `.git/shallow` before running `gix`
/// so unsupported extensions (custom filters, unknown v1 extensions, sparse checkout,
/// malformed shallow grafts) reliably return `NATIVE_GIT_UNSUPPORTED_EXTENSION` for CLI fallback.
fn check_supported_repository_layout(layout: &DiscoveredGitLayout) -> Result<(), EngineError> {
    let mut config_paths = vec![layout.common_dir.join("config")];
    let wt_config = layout.git_dir.join("config.worktree");
    if wt_config.is_file() {
        config_paths.push(wt_config);
    }

    let mut format_version: u32 = 0;
    let mut extension_entries: Vec<(String, String)> = Vec::new();
    let mut has_custom_filter = false;
    let mut has_sparse_checkout = false;

    for config_path in config_paths {
        let Ok(content) = fs::read_to_string(&config_path) else {
            continue;
        };
        let mut current_section = String::new();
        let mut current_subsection: Option<String> = None;

        for raw_line in content.lines() {
            let line = raw_line.trim();
            if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
                continue;
            }
            if line.starts_with('[') && line.ends_with(']') {
                let inner = line[1..line.len() - 1].trim();
                if let Some((sec, sub)) = inner.split_once(char::is_whitespace) {
                    current_section = sec.to_ascii_lowercase();
                    current_subsection = Some(sub.trim().trim_matches('"').to_string());
                } else {
                    current_section = inner.to_ascii_lowercase();
                    current_subsection = None;
                }
                continue;
            }
            let Some((raw_key, raw_val)) = line.split_once('=') else {
                continue;
            };
            let key = raw_key.trim().to_ascii_lowercase();
            let val = raw_val
                .split(&['#', ';'][..])
                .next()
                .unwrap_or("")
                .trim()
                .trim_matches('"')
                .to_string();

            match current_section.as_str() {
                "core" => {
                    if key == "repositoryformatversion" {
                        if let Ok(v) = val.parse::<u32>() {
                            format_version = format_version.max(v);
                        }
                    } else if (key == "sparsecheckout" || key == "sparsecheckoutcone")
                        && val.eq_ignore_ascii_case("true")
                    {
                        has_sparse_checkout = true;
                    }
                }
                "extensions" => {
                    extension_entries.push((key, val));
                }
                "filter" => {
                    if current_subsection.is_some()
                        && matches!(key.as_str(), "clean" | "smudge" | "process")
                        && !val.is_empty()
                    {
                        has_custom_filter = true;
                    }
                }
                _ => {}
            }
        }
    }

    if format_version > 1 {
        return Err(EngineError::new(
            EngineErrorCode::GitUnsupportedExtension,
            format!("Unsupported core.repositoryformatversion={format_version}"),
        ));
    }

    if format_version >= 1 {
        for (ext_key, ext_val) in extension_entries {
            match ext_key.as_str() {
                "worktreeconfig" | "relativeworktrees" | "preciousobjects" | "noop" => {}
                "objectformat" if ext_val.eq_ignore_ascii_case("sha1") => {}
                _ => {
                    return Err(EngineError::new(
                        EngineErrorCode::GitUnsupportedExtension,
                        format!("Unsupported git repository extension: {ext_key}={ext_val}"),
                    ));
                }
            }
        }
    }

    if has_sparse_checkout {
        return Err(EngineError::new(
            EngineErrorCode::GitUnsupportedExtension,
            "Sparse checkout repositories require git CLI fallback",
        ));
    }

    if has_custom_filter {
        return Err(EngineError::new(
            EngineErrorCode::GitUnsupportedExtension,
            "Custom clean/smudge/process git filter requires git CLI fallback",
        ));
    }

    // Check `.gitattributes` and `info/attributes` for `filter=` directives.
    let mut attr_paths = vec![layout.common_dir.join("info").join("attributes")];
    if let Some(ref wt) = layout.worktree_root {
        attr_paths.push(wt.join(".gitattributes"));
    }
    for attr_path in attr_paths {
        if let Ok(text) = fs::read_to_string(&attr_path) {
            for line in text.lines() {
                let trimmed = line.trim();
                if trimmed.is_empty() || trimmed.starts_with('#') {
                    continue;
                }
                if trimmed.split_whitespace().skip(1).any(|tok| {
                    tok.starts_with("filter=") && !tok.eq_ignore_ascii_case("filter=false")
                }) {
                    return Err(EngineError::new(
                        EngineErrorCode::GitUnsupportedExtension,
                        format!(
                            "Custom filter attribute in {} requires git CLI fallback",
                            attr_path.display()
                        ),
                    ));
                }
            }
        }
    }

    // Validate `.git/shallow` if present: malformed/corrupt shallow file triggers CLI fallback.
    for shallow_path in [
        layout.git_dir.join("shallow"),
        layout.common_dir.join("shallow"),
    ] {
        if shallow_path.is_file() {
            let text = fs::read_to_string(&shallow_path).map_err(|err| {
                EngineError::new(
                    EngineErrorCode::GitUnsupportedExtension,
                    format!("Unreadable shallow file {}: {err}", shallow_path.display()),
                )
            })?;
            for raw_line in text.lines() {
                let trimmed = raw_line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let valid_hex = (trimmed.len() == 40 || trimmed.len() == 64)
                    && trimmed.bytes().all(|b| b.is_ascii_hexdigit());
                if !valid_hex {
                    return Err(EngineError::new(
                        EngineErrorCode::GitUnsupportedExtension,
                        format!("Malformed shallow boundary entry in {}", shallow_path.display()),
                    ));
                }
            }
        }
    }

    Ok(())
}

fn open_supported_repo(cwd: &str) -> Result<Option<(gix::Repository, DiscoveredGitLayout)>, EngineError> {
    let start = Path::new(cwd);
    if !start.exists() {
        return Ok(None);
    }
    let Some(layout) = find_git_layout(start) else {
        return Ok(None);
    };

    check_supported_repository_layout(&layout)?;

    let repo = gix::open(&layout.git_dir).map_err(|err| {
        let msg = err.to_string();
        let lower = msg.to_ascii_lowercase();
        if lower.contains("extension")
            || lower.contains("unsupported")
            || lower.contains("sha256")
            || lower.contains("reftable")
            || lower.contains("shallow")
            || lower.contains("format version")
        {
            EngineError::new(EngineErrorCode::GitUnsupportedExtension, msg)
        } else {
            EngineError::new(EngineErrorCode::GitIoError, msg)
        }
    })?;

    Ok(Some((repo, layout)))
}

fn open_required_repo(cwd: &str) -> Result<(gix::Repository, DiscoveredGitLayout), EngineError> {
    match open_supported_repo(cwd)? {
        Some(pair) => Ok(pair),
        None => Err(EngineError::new(
            EngineErrorCode::GitNotARepository,
            format!("Not a git repository: {cwd}"),
        )),
    }
}

pub fn git_status(cwd: &str, options: GitStatusOptions) -> Result<GitStatusOutput, EngineError> {
    let Some((repo, layout)) = open_supported_repo(cwd)? else {
        return Ok(GitStatusOutput {
            is_git: false,
            repo_root: None,
            git_dir: None,
            common_dir: None,
            main_repo_root: None,
            head_sha: None,
            current_branch: None,
            is_detached: false,
            upstream_ref: None,
            ahead_behind: None,
            base_ref: None,
            base_ahead_behind: None,
            remote_url: None,
            is_dirty: false,
            has_unpushed_commits: false,
            entries: Vec::new(),
        });
    };

    let workdir = repo
        .workdir()
        .map(|p| fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf()))
        .or_else(|| layout.worktree_root.clone());

    let git_dir = fs::canonicalize(repo.git_dir()).unwrap_or_else(|_| repo.git_dir().to_path_buf());
    let common_dir =
        fs::canonicalize(repo.common_dir()).unwrap_or_else(|_| repo.common_dir().to_path_buf());

    let main_repo_root = if git_dir != common_dir {
        common_dir
            .parent()
            .map(|p| p.to_string_lossy().into_owned())
    } else {
        None
    };

    let head = repo
        .head()
        .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?;

    let (current_branch, is_detached) = match head.referent_name() {
        Some(name) => {
            let full = name.as_bstr().to_str_lossy();
            let short = full.strip_prefix("refs/heads/").unwrap_or(&full).to_string();
            (Some(short), false)
        }
        None => (None, head.is_detached()),
    };

    let head_id = head.id().map(|id| id.detach());
    let head_sha = head_id.map(|id| id.to_string());

    let (upstream_ref, upstream_id, remote_name) =
        resolve_upstream(&repo, current_branch.as_deref());

    let ahead_behind = match (head_id, upstream_id) {
        (Some(h), Some(u)) => compute_ahead_behind(&repo, h, u)?,
        _ => None,
    };

    let base_ahead_behind = match (&options.base_ref, head_id) {
        (Some(base), Some(h)) => {
            if let Ok(base_obj) = repo.rev_parse_single(base.as_bytes().as_bstr()) {
                let base_id = base_obj.detach();
                compute_ahead_behind(&repo, h, base_id)?
            } else {
                None
            }
        }
        _ => None,
    };

    let remote_url = resolve_remote_url(&repo, remote_name.as_deref());
    let has_unpushed_commits = compute_has_unpushed_commits(&repo, head_id)?;

    let entries = collect_status_entries(&repo, options.include_untracked, options.max_entries)?;
    let is_dirty = !entries.is_empty();

    Ok(GitStatusOutput {
        is_git: true,
        repo_root: workdir.map(|p| p.to_string_lossy().into_owned()),
        git_dir: Some(git_dir.to_string_lossy().into_owned()),
        common_dir: Some(common_dir.to_string_lossy().into_owned()),
        main_repo_root,
        head_sha,
        current_branch,
        is_detached,
        upstream_ref,
        ahead_behind,
        base_ref: options.base_ref,
        base_ahead_behind,
        remote_url,
        is_dirty,
        has_unpushed_commits,
        entries,
    })
}

fn resolve_upstream(
    repo: &gix::Repository,
    branch: Option<&str>,
) -> (Option<String>, Option<gix::ObjectId>, Option<String>) {
    let Some(branch) = branch else {
        return (None, None, None);
    };
    let config = repo.config_snapshot();
    let remote_key = format!("branch.{branch}.remote");
    let merge_key = format!("branch.{branch}.merge");
    let remote = config
        .string(&remote_key)
        .map(|s| s.to_str_lossy().into_owned());
    let merge = config
        .string(&merge_key)
        .map(|s| s.to_str_lossy().into_owned());

    let (Some(remote_name), Some(merge_ref)) = (remote.clone(), merge) else {
        return (None, None, remote);
    };

    let short_merge = merge_ref
        .strip_prefix("refs/heads/")
        .unwrap_or(merge_ref.as_str());
    let display = format!("{remote_name}/{short_merge}");
    let full_ref = format!("refs/remotes/{remote_name}/{short_merge}");
    let target_id = repo
        .find_reference(&full_ref)
        .ok()
        .and_then(|mut r| r.peel_to_id().ok())
        .map(|id| id.detach());

    (Some(display), target_id, Some(remote_name))
}

fn resolve_remote_url(repo: &gix::Repository, preferred_remote: Option<&str>) -> Option<String> {
    let config = repo.config_snapshot();
    if let Some(name) = preferred_remote {
        let key = format!("remote.{name}.url");
        if let Some(url) = config.string(&key) {
            return Some(url.to_str_lossy().into_owned());
        }
    }
    if let Some(url) = config.string("remote.origin.url") {
        return Some(url.to_str_lossy().into_owned());
    }
    for name in repo.remote_names() {
        let name_str = name.to_str_lossy();
        let key = format!("remote.{name_str}.url");
        if let Some(url) = config.string(&key) {
            return Some(url.to_str_lossy().into_owned());
        }
    }
    None
}

fn compute_ahead_behind(
    repo: &gix::Repository,
    head_id: gix::ObjectId,
    target_id: gix::ObjectId,
) -> Result<Option<GitAheadBehind>, EngineError> {
    if head_id == target_id {
        return Ok(Some(GitAheadBehind {
            ahead: 0,
            behind: 0,
        }));
    }

    let ahead = count_commits_excluding(repo, head_id, &[target_id])?;
    let behind = count_commits_excluding(repo, target_id, &[head_id])?;
    Ok(Some(GitAheadBehind { ahead, behind }))
}

fn count_commits_excluding(
    repo: &gix::Repository,
    tip: gix::ObjectId,
    hidden: &[gix::ObjectId],
) -> Result<u32, EngineError> {
    let walk = repo
        .rev_walk([tip])
        .with_hidden(hidden.iter().copied())
        .all()
        .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?;

    let mut count = 0u32;
    for entry in walk {
        entry.map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?;
        count = count.saturating_add(1);
    }
    Ok(count)
}

fn compute_has_unpushed_commits(
    repo: &gix::Repository,
    head_id: Option<gix::ObjectId>,
) -> Result<bool, EngineError> {
    let Some(head_id) = head_id else {
        return Ok(false);
    };

    let mut remote_tips = Vec::new();
    if let Ok(refs) = repo.references() {
        if let Ok(prefixed) = refs.prefixed("refs/remotes/") {
            for reference in prefixed.flatten() {
                if let Ok(id) = reference.into_fully_peeled_id() {
                    remote_tips.push(id.detach());
                }
            }
        }
    }

    if remote_tips.is_empty() {
        // Repo has commits at HEAD but no remote tracking refs at all -> unpushed.
        return Ok(true);
    }

    let unpushed_count = count_commits_excluding(repo, head_id, &remote_tips)?;
    Ok(unpushed_count > 0)
}

fn collect_status_entries(
    repo: &gix::Repository,
    include_untracked: bool,
    max_entries: Option<usize>,
) -> Result<Vec<GitStatusEntry>, EngineError> {
    let untracked = if include_untracked {
        UntrackedFiles::Files
    } else {
        UntrackedFiles::None
    };

    let platform = repo
        .status(gix::progress::Discard)
        .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?
        .untracked_files(untracked);

    let iter = platform
        .into_iter(Vec::<BString>::new())
        .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?;

    let mut merged: BTreeMap<String, GitStatusEntry> = BTreeMap::new();

    for item_res in iter {
        let item = item_res
            .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?;

        match item {
            StatusItem::TreeIndex(change) => {
                let (path, old_path, status_label) = match change {
                    gix::diff::index::Change::Addition { location, .. } => {
                        (location.to_str_lossy().into_owned(), None, "added")
                    }
                    gix::diff::index::Change::Deletion { location, .. } => {
                        (location.to_str_lossy().into_owned(), None, "deleted")
                    }
                    gix::diff::index::Change::Modification {
                        location,
                        previous_entry_mode,
                        entry_mode,
                        ..
                    } => {
                        let label = if previous_entry_mode != entry_mode
                            && (previous_entry_mode == gix::index::entry::Mode::SYMLINK
                                || entry_mode == gix::index::entry::Mode::SYMLINK)
                        {
                            "typechange"
                        } else {
                            "modified"
                        };
                        (location.to_str_lossy().into_owned(), None, label)
                    }
                    gix::diff::index::Change::Rewrite {
                        source_location,
                        location,
                        copy,
                        ..
                    } => (
                        location.to_str_lossy().into_owned(),
                        Some(source_location.to_str_lossy().into_owned()),
                        if copy { "copied" } else { "renamed" },
                    ),
                };

                let entry = merged
                    .entry(path.clone())
                    .or_insert_with(|| GitStatusEntry {
                        path,
                        old_path: None,
                        index_status: None,
                        worktree_status: None,
                    });
                entry.index_status = Some(status_label.to_string());
                if old_path.is_some() {
                    entry.old_path = old_path;
                }
            }
            StatusItem::IndexWorktree(iw_item) => {
                use gix::status::plumbing::index_as_worktree_with_renames::Summary;
                let Some(summary) = iw_item.summary() else {
                    continue;
                };
                let status_label = match summary {
                    Summary::Removed => "deleted",
                    Summary::Added => "untracked",
                    Summary::Modified => "modified",
                    Summary::TypeChange => "typechange",
                    Summary::Renamed => "renamed",
                    Summary::Copied => "copied",
                    Summary::IntentToAdd => "added",
                    Summary::Conflict => "conflicted",
                };
                let path = iw_item.rela_path().to_str_lossy().into_owned();
                let old_path = match &iw_item {
                    gix::status::index_worktree::Item::Rewrite { source, .. } => {
                        Some(source.rela_path().to_str_lossy().into_owned())
                    }
                    _ => None,
                };
                let entry = merged
                    .entry(path.clone())
                    .or_insert_with(|| GitStatusEntry {
                        path,
                        old_path: None,
                        index_status: None,
                        worktree_status: None,
                    });
                entry.worktree_status = Some(status_label.to_string());
                if old_path.is_some() {
                    entry.old_path = old_path;
                }
            }
        }

        if let Some(limit) = max_entries {
            if merged.len() >= limit {
                break;
            }
        }
    }

    Ok(merged.into_values().collect())
}

pub fn git_log(cwd: &str, options: GitLogOptions) -> Result<Vec<GitCommitOutput>, EngineError> {
    let (repo, _layout) = open_required_repo(cwd)?;

    let start_rev = options.revision.as_deref().unwrap_or("HEAD");
    let start_id = match repo.rev_parse_single(start_rev.as_bytes().as_bstr()) {
        Ok(id) => id.detach(),
        Err(err) => {
            // Unborn HEAD with default "HEAD" returns empty commit list cleanly.
            if options.revision.is_none() && repo.head().is_ok_and(|h| h.is_unborn()) {
                return Ok(Vec::new());
            }
            return Err(EngineError::new(
                EngineErrorCode::GitInvalidRevision,
                format!("Invalid revision '{start_rev}': {err}"),
            ));
        }
    };

    let hidden: Vec<gix::ObjectId> = match options.exclude_revision.as_deref() {
        Some(exclude) if !exclude.is_empty() => {
            let id = repo
                .rev_parse_single(exclude.as_bytes().as_bstr())
                .map_err(|err| {
                    EngineError::new(
                        EngineErrorCode::GitInvalidRevision,
                        format!("Invalid exclude revision '{exclude}': {err}"),
                    )
                })?
                .detach();
            vec![id]
        }
        _ => Vec::new(),
    };

    let walk = repo
        .rev_walk([start_id])
        .with_hidden(hidden)
        .sorting(Sorting::ByCommitTime(CommitTimeOrder::NewestFirst))
        .all()
        .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?;

    let mut commits = Vec::new();
    for info_res in walk {
        if commits.len() >= options.max_count {
            break;
        }
        let info = info_res
            .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?;
        let commit = repo
            .find_commit(info.id)
            .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?;

        let sha = commit.id.to_string();
        let short_sha = sha.chars().take(7).collect();
        let message_ref = commit
            .message()
            .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?;
        let subject = message_ref.title.to_str_lossy().trim_end().to_string();
        let body = message_ref
            .body
            .map(|b| b.to_str_lossy().into_owned())
            .unwrap_or_default();

        let author = commit
            .author()
            .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?;
        let author_name = author.name.to_str_lossy().into_owned();
        let author_email = author.email.to_str_lossy().into_owned();
        let time = author.time().unwrap_or_default();
        let author_timestamp = time.seconds;
        let author_date = format_git_iso_date(time.seconds, time.offset);

        let parent_shas: Vec<String> = commit.parent_ids().map(|p| p.to_string()).collect();

        let files = if options.include_files {
            collect_commit_files(&repo, &commit)?
        } else {
            Vec::new()
        };

        commits.push(GitCommitOutput {
            sha,
            short_sha,
            subject,
            body,
            author_name,
            author_email,
            author_timestamp,
            author_date,
            parent_shas,
            files,
        });
    }

    Ok(commits)
}

fn collect_commit_files(
    repo: &gix::Repository,
    commit: &gix::Commit<'_>,
) -> Result<Vec<GitCommitFile>, EngineError> {
    let new_tree = commit
        .tree()
        .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?;
    let parent_tree = match commit.parent_ids().next() {
        Some(parent_id) => {
            let parent = repo
                .find_commit(parent_id)
                .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?;
            Some(
                parent
                    .tree()
                    .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?,
            )
        }
        None => None,
    };

    let changes = repo
        .diff_tree_to_tree(parent_tree.as_ref(), Some(&new_tree), None)
        .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?;

    let mut files = Vec::with_capacity(changes.len());
    for change in changes {
        let file = match change {
            ChangeDetached::Addition { location, .. } => GitCommitFile {
                path: location.to_str_lossy().into_owned(),
                old_path: None,
                status: "added".to_string(),
            },
            ChangeDetached::Deletion { location, .. } => GitCommitFile {
                path: location.to_str_lossy().into_owned(),
                old_path: None,
                status: "deleted".to_string(),
            },
            ChangeDetached::Modification {
                location,
                previous_entry_mode,
                entry_mode,
                ..
            } => {
                let status = if previous_entry_mode != entry_mode
                    && (previous_entry_mode.is_link() || entry_mode.is_link())
                {
                    "typechange"
                } else {
                    "modified"
                };
                GitCommitFile {
                    path: location.to_str_lossy().into_owned(),
                    old_path: None,
                    status: status.to_string(),
                }
            }
            ChangeDetached::Rewrite {
                source_location,
                location,
                ..
            } => GitCommitFile {
                path: location.to_str_lossy().into_owned(),
                old_path: Some(source_location.to_str_lossy().into_owned()),
                status: "renamed".to_string(),
            },
        };
        files.push(file);
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}

fn format_git_iso_date(seconds: i64, offset_seconds: i32) -> String {
    // Convert unix timestamp + tz offset to RFC3339 / ISO-8601 (`YYYY-MM-DDTHH:MM:SS+HH:MM`).
    let local_secs = seconds + i64::from(offset_seconds);
    let days = local_secs.div_euclid(86_400);
    let secs_of_day = local_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    // Howard Hinnant's civil-from-days algorithm (exact, no external chrono dep).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };

    let sign = if offset_seconds >= 0 { '+' } else { '-' };
    let abs_offset = offset_seconds.unsigned_abs();
    let off_hours = abs_offset / 3_600;
    let off_mins = (abs_offset % 3_600) / 60;

    format!(
        "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}{sign}{off_hours:02}:{off_mins:02}"
    )
}

pub fn git_diff(cwd: &str, options: GitDiffOptions) -> Result<GitDiffOutput, EngineError> {
    let (repo, _layout) = open_required_repo(cwd)?;

    let files = match options.mode {
        GitDiffMode::Range => diff_range(&repo, &options)?,
        GitDiffMode::Staged => diff_staged(&repo, &options)?,
        GitDiffMode::Unstaged => diff_unstaged(&repo, &options)?,
        GitDiffMode::Uncommitted => diff_uncommitted(&repo, &options)?,
    };

    let mut total_additions = 0u32;
    let mut total_deletions = 0u32;
    for file in &files {
        total_additions = total_additions.saturating_add(file.additions);
        total_deletions = total_deletions.saturating_add(file.deletions);
    }

    Ok(GitDiffOutput {
        files,
        total_additions,
        total_deletions,
    })
}

fn matches_path_filter(path: &str, filters: &[String]) -> bool {
    if filters.is_empty() {
        return true;
    }
    let normalized = path.trim_start_matches("./");
    filters.iter().any(|raw| {
        let filter = raw.trim().trim_start_matches("./").trim_end_matches('/');
        if filter.is_empty() {
            return true;
        }
        normalized == filter || normalized.starts_with(&format!("{filter}/"))
    })
}

fn read_blob_bytes(
    repo: &gix::Repository,
    id: gix::ObjectId,
    max_file_bytes: usize,
) -> Result<BlobData, EngineError> {
    let header = repo
        .find_header(id)
        .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?;
    if header.size() as usize > max_file_bytes {
        return Ok(BlobData::TooLarge);
    }
    let obj = repo
        .find_object(id)
        .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?;
    Ok(BlobData::Bytes(obj.detach().data))
}

fn read_worktree_bytes(
    workdir: &Path,
    rel_path: &str,
    max_file_bytes: usize,
) -> Result<BlobData, EngineError> {
    let full_path = workdir.join(rel_path);
    let meta = match fs::symlink_metadata(&full_path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(BlobData::Missing),
        Err(err) => return Err(EngineError::from_io(err, "Failed to stat worktree file")),
    };
    if meta.is_dir() {
        return Ok(BlobData::Missing);
    }
    if meta.file_type().is_symlink() {
        let target = fs::read_link(&full_path)
            .map_err(|err| EngineError::from_io(err, "Failed to read symlink"))?;
        return Ok(BlobData::Bytes(
            target.to_string_lossy().as_bytes().to_vec(),
        ));
    }
    if meta.len() as usize > max_file_bytes {
        return Ok(BlobData::TooLarge);
    }
    let bytes = fs::read(&full_path)
        .map_err(|err| EngineError::from_io(err, "Failed to read worktree file"))?;
    Ok(BlobData::Bytes(bytes))
}

enum BlobData {
    Missing,
    TooLarge,
    Bytes(Vec<u8>),
}

fn resolve_tree_for_rev<'repo>(
    repo: &'repo gix::Repository,
    rev: &str,
) -> Result<Option<gix::Tree<'repo>>, EngineError> {
    let obj = match repo.rev_parse_single(rev.as_bytes().as_bstr()) {
        Ok(id) => id,
        Err(err) => {
            if rev == "HEAD" && repo.head().is_ok_and(|h| h.is_unborn()) {
                return Ok(None);
            }
            return Err(EngineError::new(
                EngineErrorCode::GitInvalidRevision,
                format!("Invalid revision '{rev}': {err}"),
            ));
        }
    };
    let peeled = obj
        .object()
        .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?
        .peel_to_tree()
        .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?;
    Ok(Some(peeled))
}

fn diff_range(
    repo: &gix::Repository,
    options: &GitDiffOptions,
) -> Result<Vec<GitDiffFile>, EngineError> {
    let base_rev = options.base_ref.as_deref().ok_or_else(|| {
        EngineError::new(
            EngineErrorCode::GitInvalidRevision,
            "baseRef is required for mode='range'",
        )
    })?;
    let head_rev = options.head_ref.as_deref().unwrap_or("HEAD");

    let old_tree = resolve_tree_for_rev(repo, base_rev)?;
    let new_tree = resolve_tree_for_rev(repo, head_rev)?;
    let changes = repo
        .diff_tree_to_tree(old_tree.as_ref(), new_tree.as_ref(), None)
        .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?;

    let mut files = Vec::new();
    for change in changes {
        let (path, old_path, change_kind, old_id, new_id) = match change {
            ChangeDetached::Addition { location, id, .. } => (
                location.to_str_lossy().into_owned(),
                None,
                "added",
                None,
                Some(id),
            ),
            ChangeDetached::Deletion { location, id, .. } => (
                location.to_str_lossy().into_owned(),
                None,
                "deleted",
                Some(id),
                None,
            ),
            ChangeDetached::Modification {
                location,
                previous_id,
                id,
                ..
            } => (
                location.to_str_lossy().into_owned(),
                None,
                "modified",
                Some(previous_id),
                Some(id),
            ),
            ChangeDetached::Rewrite {
                source_location,
                source_id,
                location,
                id,
                ..
            } => (
                location.to_str_lossy().into_owned(),
                Some(source_location.to_str_lossy().into_owned()),
                "renamed",
                Some(source_id),
                Some(id),
            ),
        };

        if !matches_path_filter(&path, &options.paths) {
            continue;
        }

        let old_data = match old_id {
            Some(id) => read_blob_bytes(repo, id, options.max_file_bytes)?,
            None => BlobData::Missing,
        };
        let new_data = match new_id {
            Some(id) => read_blob_bytes(repo, id, options.max_file_bytes)?,
            None => BlobData::Missing,
        };

        files.push(build_diff_file(
            path,
            old_path,
            change_kind,
            old_data,
            new_data,
            options.context_lines,
        ));
    }

    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}

fn diff_staged(
    repo: &gix::Repository,
    options: &GitDiffOptions,
) -> Result<Vec<GitDiffFile>, EngineError> {
    let platform = repo
        .status(gix::progress::Discard)
        .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?
        .untracked_files(UntrackedFiles::None);

    let iter = platform
        .into_iter(Vec::<BString>::new())
        .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?;

    let mut files = Vec::new();
    for item_res in iter {
        let item = item_res
            .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?;
        let StatusItem::TreeIndex(change) = item else {
            continue;
        };

        let (path, old_path, change_kind, old_id, new_id) = match change {
            gix::diff::index::Change::Addition { location, id, .. } => (
                location.to_str_lossy().into_owned(),
                None,
                "added",
                None,
                Some(id.into_owned()),
            ),
            gix::diff::index::Change::Deletion { location, id, .. } => (
                location.to_str_lossy().into_owned(),
                None,
                "deleted",
                Some(id.into_owned()),
                None,
            ),
            gix::diff::index::Change::Modification {
                location,
                previous_id,
                id,
                ..
            } => (
                location.to_str_lossy().into_owned(),
                None,
                "modified",
                Some(previous_id.into_owned()),
                Some(id.into_owned()),
            ),
            gix::diff::index::Change::Rewrite {
                source_location,
                source_id,
                location,
                id,
                ..
            } => (
                location.to_str_lossy().into_owned(),
                Some(source_location.to_str_lossy().into_owned()),
                "renamed",
                Some(source_id.into_owned()),
                Some(id.into_owned()),
            ),
        };

        if !matches_path_filter(&path, &options.paths) {
            continue;
        }

        let old_data = match old_id {
            Some(id) => read_blob_bytes(repo, id, options.max_file_bytes)?,
            None => BlobData::Missing,
        };
        let new_data = match new_id {
            Some(id) => read_blob_bytes(repo, id, options.max_file_bytes)?,
            None => BlobData::Missing,
        };

        files.push(build_diff_file(
            path,
            old_path,
            change_kind,
            old_data,
            new_data,
            options.context_lines,
        ));
    }

    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}

fn diff_unstaged(
    repo: &gix::Repository,
    options: &GitDiffOptions,
) -> Result<Vec<GitDiffFile>, EngineError> {
    let workdir = repo.workdir().ok_or_else(|| {
        EngineError::new(
            EngineErrorCode::GitIoError,
            "Bare repositories do not have a working tree",
        )
    })?;
    let index = repo
        .index_or_empty()
        .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?;

    let untracked = if options.include_untracked {
        UntrackedFiles::Files
    } else {
        UntrackedFiles::None
    };

    let iter = repo
        .status(gix::progress::Discard)
        .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?
        .untracked_files(untracked)
        .into_index_worktree_iter(Vec::<BString>::new())
        .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?;

    let mut files = Vec::new();
    for item_res in iter {
        let item = item_res
            .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?;
        let Some(summary) = item.summary() else {
            continue;
        };
        let path = item.rela_path().to_str_lossy().into_owned();
        if !matches_path_filter(&path, &options.paths) {
            continue;
        }

        use gix::status::plumbing::index_as_worktree_with_renames::Summary;
        let change_kind = match summary {
            Summary::Added | Summary::IntentToAdd => "added",
            Summary::Removed => "deleted",
            Summary::Renamed => "renamed",
            Summary::TypeChange => "typechange",
            _ => "modified",
        };

        let old_data = match index.entry_by_path(BStr::new(path.as_bytes())) {
            Some(entry) => read_blob_bytes(repo, entry.id, options.max_file_bytes)?,
            None => BlobData::Missing,
        };
        let new_data = if change_kind == "deleted" {
            BlobData::Missing
        } else {
            read_worktree_bytes(workdir, &path, options.max_file_bytes)?
        };

        files.push(build_diff_file(
            path,
            None,
            change_kind,
            old_data,
            new_data,
            options.context_lines,
        ));
    }

    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}

fn diff_uncommitted(
    repo: &gix::Repository,
    options: &GitDiffOptions,
) -> Result<Vec<GitDiffFile>, EngineError> {
    let workdir = repo.workdir().ok_or_else(|| {
        EngineError::new(
            EngineErrorCode::GitIoError,
            "Bare repositories do not have a working tree",
        )
    })?;

    let base_rev = options.base_ref.as_deref().unwrap_or("HEAD");
    let base_tree = resolve_tree_for_rev(repo, base_rev)?;

    let mut candidate_paths: HashSet<String> = HashSet::new();
    let mut old_blobs_by_path: HashMap<String, gix::ObjectId> = HashMap::new();

    // If base_ref != HEAD, collect tree-to-HEAD changed paths too.
    if options.base_ref.is_some() {
        let head_tree = resolve_tree_for_rev(repo, "HEAD")?;
        let tree_changes = repo
            .diff_tree_to_tree(base_tree.as_ref(), head_tree.as_ref(), None)
            .map_err(|err| EngineError::new(EngineErrorCode::GitIoError, err.to_string()))?;
        for change in tree_changes {
            let loc = change.location().to_str_lossy().into_owned();
            candidate_paths.insert(loc);
        }
    }

    // Collect all staged + unstaged + untracked paths from status.
    let status_entries = collect_status_entries(repo, options.include_untracked, None)?;
    for entry in status_entries {
        candidate_paths.insert(entry.path);
    }

    let mut sorted_paths: Vec<String> = candidate_paths
        .into_iter()
        .filter(|path| matches_path_filter(path, &options.paths))
        .collect();
    sorted_paths.sort();

    // Resolve each candidate's blob ID in base_tree.
    if let Some(ref tree) = base_tree {
        for path in &sorted_paths {
            if let Ok(Some(entry)) = tree.lookup_entry_by_path(Path::new(path)) {
                if !entry.mode().is_tree() {
                    old_blobs_by_path.insert(path.clone(), entry.object_id());
                }
            }
        }
    }

    let mut files = Vec::new();
    for path in sorted_paths {
        let old_data = match old_blobs_by_path.get(&path) {
            Some(id) => read_blob_bytes(repo, *id, options.max_file_bytes)?,
            None => BlobData::Missing,
        };
        let new_data = read_worktree_bytes(workdir, &path, options.max_file_bytes)?;

        // Skip if both missing or byte-identical (e.g. staged then reverted back in worktree).
        match (&old_data, &new_data) {
            (BlobData::Missing, BlobData::Missing) => continue,
            (BlobData::Bytes(a), BlobData::Bytes(b)) if a == b => continue,
            _ => {}
        }

        let change_kind = match (&old_data, &new_data) {
            (BlobData::Missing, _) => "added",
            (_, BlobData::Missing) => "deleted",
            _ => "modified",
        };

        files.push(build_diff_file(
            path,
            None,
            change_kind,
            old_data,
            new_data,
            options.context_lines,
        ));
    }

    Ok(files)
}

fn is_binary_bytes(bytes: &[u8]) -> bool {
    let probe_len = bytes.len().min(BINARY_PROBE_BYTES);
    bytes[..probe_len].contains(&0)
}

fn build_diff_file(
    path: String,
    old_path: Option<String>,
    change: &str,
    old_data: BlobData,
    new_data: BlobData,
    context_lines: usize,
) -> GitDiffFile {
    let is_new = change == "added";
    let is_deleted = change == "deleted";

    if matches!(old_data, BlobData::TooLarge) || matches!(new_data, BlobData::TooLarge) {
        return GitDiffFile {
            path,
            old_path,
            status: "too_large".to_string(),
            change: change.to_string(),
            is_new,
            is_deleted,
            additions: 0,
            deletions: 0,
            hunks: Vec::new(),
        };
    }

    let old_bytes = match old_data {
        BlobData::Bytes(b) => b,
        _ => Vec::new(),
    };
    let new_bytes = match new_data {
        BlobData::Bytes(b) => b,
        _ => Vec::new(),
    };

    if is_binary_bytes(&old_bytes) || is_binary_bytes(&new_bytes) {
        return GitDiffFile {
            path,
            old_path,
            status: "binary".to_string(),
            change: change.to_string(),
            is_new,
            is_deleted,
            additions: 0,
            deletions: 0,
            hunks: Vec::new(),
        };
    }

    let old_text = String::from_utf8_lossy(&old_bytes);
    let new_text = String::from_utf8_lossy(&new_bytes);
    let (hunks, additions, deletions) =
        compute_unified_hunks(&old_text, &new_text, context_lines);

    GitDiffFile {
        path,
        old_path,
        status: "ok".to_string(),
        change: change.to_string(),
        is_new,
        is_deleted,
        additions,
        deletions,
        hunks,
    }
}

fn split_lines_without_newline(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    text.split_inclusive('\n')
        .map(|line| {
            let stripped = line.strip_suffix('\n').unwrap_or(line);
            stripped.strip_suffix('\r').unwrap_or(stripped)
        })
        .collect()
}

pub fn compute_unified_hunks(
    old_text: &str,
    new_text: &str,
    context_lines: usize,
) -> (Vec<GitDiffHunk>, u32, u32) {
    let old_lines = split_lines_without_newline(old_text);
    let new_lines = split_lines_without_newline(new_text);

    let input = InternedInput::new(old_text, new_text);
    let diff = Diff::compute(Algorithm::Histogram, &input);
    let raw_hunks: Vec<imara_diff::Hunk> = diff.hunks().collect();
    if raw_hunks.is_empty() {
        return (Vec::new(), 0, 0);
    }

    let ctx = context_lines as u32;
    let mut groups: Vec<Vec<imara_diff::Hunk>> = Vec::new();
    for hunk in raw_hunks {
        let should_merge = groups.last().and_then(|g| g.last()).is_some_and(|prev| {
            hunk.before.start <= prev.before.end.saturating_add(ctx.saturating_mul(2))
                && hunk.after.start <= prev.after.end.saturating_add(ctx.saturating_mul(2))
        });
        if should_merge {
            if let Some(last_group) = groups.last_mut() {
                last_group.push(hunk);
            }
        } else {
            groups.push(vec![hunk]);
        }
    }

    let mut total_additions = 0u32;
    let mut total_deletions = 0u32;
    let mut unified_hunks = Vec::with_capacity(groups.len());

    for group in groups {
        let first = &group[0];
        let last = &group[group.len() - 1];

        let old_begin = first.before.start.saturating_sub(ctx) as usize;
        let old_end = (last.before.end.saturating_add(ctx) as usize).min(old_lines.len());
        let new_begin = first.after.start.saturating_sub(ctx) as usize;
        let new_end = (last.after.end.saturating_add(ctx) as usize).min(new_lines.len());

        let mut lines = Vec::new();
        let mut old_cursor = old_begin;
        let mut new_cursor = new_begin;

        for change in group {
            let change_old_start = change.before.start as usize;
            let change_old_end = (change.before.end as usize).min(old_lines.len());
            let change_new_start = change.after.start as usize;
            let change_new_end = (change.after.end as usize).min(new_lines.len());

            // Leading / interstitial context lines.
            while old_cursor < change_old_start && new_cursor < change_new_start {
                lines.push(GitDiffLine {
                    line_type: "context".to_string(),
                    old_line_number: Some((old_cursor + 1) as u32),
                    new_line_number: Some((new_cursor + 1) as u32),
                    content: old_lines[old_cursor].to_string(),
                });
                old_cursor += 1;
                new_cursor += 1;
            }

            // Removed lines.
            while old_cursor < change_old_end {
                lines.push(GitDiffLine {
                    line_type: "remove".to_string(),
                    old_line_number: Some((old_cursor + 1) as u32),
                    new_line_number: None,
                    content: old_lines[old_cursor].to_string(),
                });
                old_cursor += 1;
                total_deletions = total_deletions.saturating_add(1);
            }

            // Added lines.
            while new_cursor < change_new_end {
                lines.push(GitDiffLine {
                    line_type: "add".to_string(),
                    old_line_number: None,
                    new_line_number: Some((new_cursor + 1) as u32),
                    content: new_lines[new_cursor].to_string(),
                });
                new_cursor += 1;
                total_additions = total_additions.saturating_add(1);
            }
        }

        // Trailing context lines.
        while old_cursor < old_end && new_cursor < new_end {
            lines.push(GitDiffLine {
                line_type: "context".to_string(),
                old_line_number: Some((old_cursor + 1) as u32),
                new_line_number: Some((new_cursor + 1) as u32),
                content: old_lines[old_cursor].to_string(),
            });
            old_cursor += 1;
            new_cursor += 1;
        }

        let old_count = (old_end - old_begin) as u32;
        let new_count = (new_end - new_begin) as u32;
        let old_start = if old_count == 0 {
            old_begin as u32
        } else {
            (old_begin + 1) as u32
        };
        let new_start = if new_count == 0 {
            new_begin as u32
        } else {
            (new_begin + 1) as u32
        };
        let header = format!("@@ -{old_start},{old_count} +{new_start},{new_count} @@");

        unified_hunks.push(GitDiffHunk {
            old_start,
            old_count,
            new_start,
            new_count,
            header,
            lines,
        });
    }

    (unified_hunks, total_additions, total_deletions)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compute_unified_hunks_produces_exact_line_numbers_and_counts() {
        let old = "a\nb\nc\nd\ne\n";
        let new = "a\nb\nc-changed\nd\ne\nf\n";
        let (hunks, adds, dels) = compute_unified_hunks(old, new, 1);

        assert_eq!(adds, 2);
        assert_eq!(dels, 1);
        assert_eq!(hunks.len(), 1);
        assert_eq!(hunks[0].header, "@@ -2,4 +2,5 @@");
        assert!(hunks[0].lines.iter().any(|l| {
            l.line_type == "remove" && l.old_line_number == Some(3) && l.content == "c"
        }));
        assert!(hunks[0].lines.iter().any(|l| {
            l.line_type == "add" && l.new_line_number == Some(3) && l.content == "c-changed"
        }));
        assert!(hunks[0].lines.iter().any(|l| {
            l.line_type == "add" && l.new_line_number == Some(6) && l.content == "f"
        }));
    }

    #[test]
    fn iso_date_formatter_matches_epoch_and_offset() {
        assert_eq!(format_git_iso_date(0, 0), "1970-01-01T00:00:00+00:00");
        assert_eq!(
            format_git_iso_date(1_700_000_000, 28_800),
            "2023-11-15T06:13:20+08:00"
        );
    }
}
