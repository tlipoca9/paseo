use ignore::gitignore::{Gitignore, GitignoreBuilder};
use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};

const CANARY_PREFIX: &str = ".paseo-watcher-canary-";

/// Default high-churn build/dependency directory names pruned natively in Rust
/// before events ever cross the N-API boundary.
const DEFAULT_PRUNED_DIR_NAMES: &[&str] = &["node_modules", "target", "dist"];

#[derive(Debug, Clone)]
pub struct GitMetadataRoots {
    pub worktree_git_dir: PathBuf,
    pub common_git_dir: Option<PathBuf>,
}

/// Resolve `.git` metadata directories for both standard repositories and linked worktrees.
pub fn resolve_git_metadata_roots(canonical_root: &Path) -> Option<GitMetadataRoots> {
    let dot_git = canonical_root.join(".git");
    let meta = fs::symlink_metadata(&dot_git).ok()?;

    if meta.is_dir() {
        let canonical_git = fs::canonicalize(&dot_git).unwrap_or(dot_git);
        return Some(GitMetadataRoots {
            worktree_git_dir: canonical_git,
            common_git_dir: None,
        });
    }

    if !meta.is_file() {
        return None;
    }

    // Linked worktree: `.git` is a text file containing `gitdir: <path>`.
    let raw = fs::read_to_string(&dot_git).ok()?;
    let gitdir_line = raw
        .lines()
        .find_map(|line| line.trim().strip_prefix("gitdir:"))?;
    let gitdir_raw = PathBuf::from(gitdir_line.trim());
    let gitdir_abs = if gitdir_raw.is_absolute() {
        gitdir_raw
    } else {
        canonical_root.join(gitdir_raw)
    };
    let canonical_git = fs::canonicalize(&gitdir_abs).unwrap_or(gitdir_abs);

    let commondir_file = canonical_git.join("commondir");
    let common_git_dir = fs::read_to_string(&commondir_file).ok().and_then(|text| {
        let rel = text.trim();
        if rel.is_empty() {
            return None;
        }
        let candidate = canonical_git.join(rel);
        let canonical_common = fs::canonicalize(&candidate).unwrap_or(candidate);
        if canonical_common == canonical_git {
            None
        } else {
            Some(canonical_common)
        }
    });

    Some(GitMetadataRoots {
        worktree_git_dir: canonical_git,
        common_git_dir,
    })
}

pub fn is_canary_path(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.starts_with(CANARY_PREFIX))
}

/// Filter events inside `.git` metadata directories for `warm` tier watching.
/// Mirrors Paseo's `git-metadata-event-rules.ts` so high-churn `.git/objects`,
/// `.git/logs`, `.git/hooks`, and `.lock` files are dropped natively in Rust.
pub fn is_relevant_warm_git_path(roots: &GitMetadataRoots, canonical_path: &Path) -> bool {
    if is_canary_path(canonical_path) {
        return true;
    }

    if let Ok(rel) = canonical_path.strip_prefix(&roots.worktree_git_dir) {
        if matches_warm_git_relative(rel, roots.common_git_dir.is_none()) {
            return true;
        }
    }

    if let Some(common_dir) = &roots.common_git_dir {
        if let Ok(rel) = canonical_path.strip_prefix(common_dir) {
            if matches_warm_git_relative(rel, true) {
                return true;
            }
        }
    }

    false
}

fn matches_warm_git_relative(rel: &Path, is_common_scope: bool) -> bool {
    let rel_str = rel.to_string_lossy().replace('\\', "/");
    if rel_str.is_empty() || rel_str.ends_with(".lock") {
        return false;
    }

    // Explicitly pruned high-churn subtrees.
    for pruned in ["objects", "logs", "hooks"] {
        if rel_str == pruned || rel_str.starts_with(&format!("{pruned}/")) {
            return false;
        }
    }

    if is_common_scope && (rel_str == "worktrees" || rel_str.starts_with("worktrees/")) {
        return false;
    }

    matches!(
        rel_str.as_str(),
        "HEAD"
            | "index"
            | "packed-refs"
            | "config"
            | "config.worktree"
            | "paseo/worktree.json"
            | "info/attributes"
            | "info/exclude"
            | "FETCH_HEAD"
            | "ORIG_HEAD"
            | "MERGE_HEAD"
            | "REBASE_HEAD"
            | "CHERRY_PICK_HEAD"
            | "REVERT_HEAD"
            | "shallow"
    ) || rel_str.starts_with("refs/heads/")
        || rel_str.starts_with("refs/tags/")
        || rel_str.starts_with("refs/remotes/")
        || rel_str.starts_with("reftable/")
        || rel_str.starts_with("rebase-merge/")
        || rel_str.starts_with("rebase-apply/")
}

pub struct IgnoreRules {
    canonical_root: PathBuf,
    explicit_ignores: Vec<PathBuf>,
    prune_default_artifacts: bool,
    respect_gitignore: bool,
    root_gitignore: Option<Gitignore>,
    nested_gitignores: HashMap<PathBuf, Option<Gitignore>>,
}

impl IgnoreRules {
    pub fn build(
        caller_root: PathBuf,
        canonical_root: PathBuf,
        explicit_paths: &[String],
        respect_gitignore: bool,
        prune_default_artifacts: bool,
    ) -> Self {
        let mut explicit_ignores = Vec::with_capacity(explicit_paths.len());
        for raw in explicit_paths {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            let raw_path = PathBuf::from(trimmed);
            let normalized = if raw_path.is_absolute() {
                remap_to_canonical(&raw_path, &caller_root, &canonical_root)
            } else {
                canonical_root.join(&raw_path)
            };
            explicit_ignores.push(normalize_lexical(&normalized));
        }

        let root_gitignore = if respect_gitignore {
            build_root_gitignore(&canonical_root)
        } else {
            None
        };

        Self {
            canonical_root,
            explicit_ignores,
            prune_default_artifacts,
            respect_gitignore,
            root_gitignore,
            nested_gitignores: HashMap::new(),
        }
    }

    pub fn reload_gitignore(&mut self) {
        self.nested_gitignores.clear();
        self.root_gitignore = if self.respect_gitignore {
            build_root_gitignore(&self.canonical_root)
        } else {
            None
        };
    }

    pub fn is_ignored(&mut self, canonical_path: &Path, is_dir: bool) -> bool {
        if is_canary_path(canonical_path) {
            return false;
        }

        let normalized_path = normalize_lexical(canonical_path);

        // 1. Caller-supplied explicit ignore roots.
        for ignored_root in &self.explicit_ignores {
            if normalized_path == *ignored_root || normalized_path.starts_with(ignored_root) {
                return true;
            }
        }

        let rel = match normalized_path.strip_prefix(&self.canonical_root) {
            Ok(rel) if !rel.as_os_str().is_empty() => rel,
            _ => return false,
        };

        // 2. Built-in high-churn artifact & .git/objects pruning.
        if self.prune_default_artifacts && matches_default_pruned_segments(rel) {
            return true;
        }

        // 3. `.gitignore` & `.git/info/exclude` via `ignore` crate.
        if !self.respect_gitignore {
            return false;
        }

        // Check nested `.gitignore` files from closest ancestor upward first (Git precedence).
        if let Some(matched) = self.check_nested_gitignores(&normalized_path, is_dir) {
            return matched;
        }

        if let Some(ref gi) = self.root_gitignore {
            let m = gi.matched_path_or_any_parents(&normalized_path, is_dir);
            if m.is_ignore() {
                return true;
            }
            if m.is_whitelist() {
                return false;
            }
        }

        false
    }

    fn check_nested_gitignores(&mut self, canonical_path: &Path, is_dir: bool) -> Option<bool> {
        let mut cursor = canonical_path.parent();
        let mut dirs = Vec::new();
        while let Some(dir) = cursor {
            if dir == self.canonical_root || !dir.starts_with(&self.canonical_root) {
                break;
            }
            dirs.push(dir.to_path_buf());
            cursor = dir.parent();
        }

        for dir in dirs {
            let entry = self.nested_gitignores.entry(dir.clone()).or_insert_with(|| {
                let gi_path = dir.join(".gitignore");
                if !gi_path.is_file() {
                    return None;
                }
                let mut builder = GitignoreBuilder::new(&dir);
                builder.add(&gi_path);
                builder.build().ok()
            });
            if let Some(gi) = entry {
                let m = gi.matched_path_or_any_parents(canonical_path, is_dir);
                if m.is_ignore() {
                    return Some(true);
                }
                if m.is_whitelist() {
                    return Some(false);
                }
            }
        }
        None
    }
}

fn build_root_gitignore(canonical_root: &Path) -> Option<Gitignore> {
    let mut builder = GitignoreBuilder::new(canonical_root);
    let mut added = false;

    let root_gi = canonical_root.join(".gitignore");
    if root_gi.is_file() {
        builder.add(&root_gi);
        added = true;
    }

    if let Some(git_roots) = resolve_git_metadata_roots(canonical_root) {
        let worktree_exclude = git_roots.worktree_git_dir.join("info").join("exclude");
        if worktree_exclude.is_file() {
            builder.add(&worktree_exclude);
            added = true;
        }
        if let Some(common_dir) = git_roots.common_git_dir {
            let common_exclude = common_dir.join("info").join("exclude");
            if common_exclude.is_file() {
                builder.add(&common_exclude);
                added = true;
            }
        }
    }

    if !added {
        return None;
    }

    builder.build().ok()
}

fn matches_default_pruned_segments(rel: &Path) -> bool {
    let mut prev_was_dot_git = false;
    for component in rel.components() {
        let Component::Normal(segment) = component else {
            prev_was_dot_git = false;
            continue;
        };
        let Some(name) = segment.to_str() else {
            prev_was_dot_git = false;
            continue;
        };
        if DEFAULT_PRUNED_DIR_NAMES.contains(&name) {
            return true;
        }
        if prev_was_dot_git && matches!(name, "objects" | "logs" | "hooks") {
            return true;
        }
        prev_was_dot_git = name == ".git";
    }
    false
}

fn remap_to_canonical(raw_path: &Path, caller_root: &Path, canonical_root: &Path) -> PathBuf {
    if let Ok(canonical) = fs::canonicalize(raw_path) {
        return canonical;
    }
    if let Ok(rel) = raw_path.strip_prefix(caller_root) {
        return canonical_root.join(rel);
    }
    raw_path.to_path_buf()
}

pub fn normalize_lexical(path: &Path) -> PathBuf {
    let mut result = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                result.pop();
            }
            other => result.push(other.as_os_str()),
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("paseo-ignore-test-{tag}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        fs::canonicalize(&dir).unwrap()
    }

    #[test]
    fn prunes_default_artifact_directories_and_git_objects() {
        let root = make_temp_dir("artifacts");
        let mut rules = IgnoreRules::build(root.clone(), root.clone(), &[], true, true);

        assert!(rules.is_ignored(&root.join("node_modules/pkg/index.js"), false));
        assert!(rules.is_ignored(&root.join("packages/a/target/debug/bin"), false));
        assert!(rules.is_ignored(&root.join("dist/bundle.js"), false));
        assert!(rules.is_ignored(&root.join(".git/objects/aa/bbcc"), false));
        assert!(rules.is_ignored(&root.join(".git/logs/HEAD"), false));
        assert!(rules.is_ignored(&root.join(".git/hooks/pre-commit"), false));

        assert!(!rules.is_ignored(&root.join("src/index.ts"), false));
        assert!(!rules.is_ignored(&root.join(".git/HEAD"), false));
        assert!(!rules.is_ignored(&root.join(".paseo-watcher-canary-abc"), false));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn respects_gitignore_and_explicit_ignore_paths() {
        let root = make_temp_dir("gitignore");
        fs::write(root.join(".gitignore"), "generated/\n*.log\n!keep.log\n").unwrap();
        let explicit = root.join("custom-skip").to_string_lossy().to_string();

        let mut rules = IgnoreRules::build(root.clone(), root.clone(), &[explicit], true, true);

        assert!(rules.is_ignored(&root.join("generated/foo.ts"), false));
        assert!(rules.is_ignored(&root.join("debug.log"), false));
        assert!(!rules.is_ignored(&root.join("keep.log"), false));
        assert!(rules.is_ignored(&root.join("custom-skip/a.txt"), false));
        assert!(!rules.is_ignored(&root.join("src/app.ts"), false));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn warm_git_metadata_filter_matches_expected_paths() {
        let root = make_temp_dir("warm");
        let git_dir = root.join(".git");
        fs::create_dir_all(&git_dir).unwrap();
        let roots = GitMetadataRoots {
            worktree_git_dir: git_dir.clone(),
            common_git_dir: None,
        };

        assert!(is_relevant_warm_git_path(&roots, &git_dir.join("HEAD")));
        assert!(is_relevant_warm_git_path(&roots, &git_dir.join("index")));
        assert!(is_relevant_warm_git_path(
            &roots,
            &git_dir.join("refs/heads/main")
        ));
        assert!(is_relevant_warm_git_path(
            &roots,
            &git_dir.join("refs/remotes/origin/main")
        ));
        assert!(is_relevant_warm_git_path(
            &roots,
            &git_dir.join(".paseo-watcher-canary-123")
        ));

        assert!(!is_relevant_warm_git_path(
            &roots,
            &git_dir.join("index.lock")
        ));
        assert!(!is_relevant_warm_git_path(
            &roots,
            &git_dir.join("objects/01/abcd")
        ));
        assert!(!is_relevant_warm_git_path(
            &roots,
            &git_dir.join("logs/HEAD")
        ));
        assert!(!is_relevant_warm_git_path(
            &roots,
            &git_dir.join("hooks/pre-push")
        ));
        assert!(!is_relevant_warm_git_path(&roots, &root.join("src/main.rs")));

        let _ = fs::remove_dir_all(&root);
    }
}
