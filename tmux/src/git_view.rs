use serde_json::json;
use std::{
    env, fs,
    io::{self, IsTerminal},
    path::{Path, PathBuf},
    process::{self, Child, Command, ExitStatus},
    thread,
    time::Duration,
};

use crate::{
    git_picker::{pick_repository, RepoChoice},
    ipc_cli::{ipc_request, non_empty_env, resolve_frame_id, root_and_frames, tmux_server_name},
    tmux::{frame_socket, owner_window, tmux},
};

struct FrameCtx {
    root: PathBuf,
    frames: PathBuf,
    id: String,
    dir: PathBuf,
}

struct SelectedRepo {
    dir: PathBuf,
    label: Option<String>,
}

fn owning_frame() -> Result<FrameCtx, String> {
    if !io::stdin().is_terminal() || !io::stdout().is_terminal() {
        return Err("The git pane must run interactively in its owning frame".into());
    }
    let id = resolve_frame_id(None, "git-view")
        .map_err(|_| "The git pane must run in its owning frame".to_string())?;
    let (root, frames) = root_and_frames();
    let dir = fs::canonicalize(frames.join(&id))
        .map_err(|_| "The git pane must run in its owning frame".to_string())?;
    let current = env::current_dir()
        .and_then(fs::canonicalize)
        .map_err(|_| "The git pane must run in its owning frame".to_string())?;
    if current != dir {
        return Err("The git pane must run in its owning frame".into());
    }
    Ok(FrameCtx {
        root,
        frames,
        id,
        dir,
    })
}

pub fn resolve_code_target(frame_dir: &Path, raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    let expanded = if let Some(rest) = trimmed.strip_prefix("~/") {
        let home = env::var("HOME").map_err(|_| "HOME is not set".to_string())?;
        PathBuf::from(home).join(rest)
    } else {
        PathBuf::from(trimmed)
    };
    let candidate = if expanded.is_absolute() {
        expanded
    } else {
        frame_dir.join(expanded)
    };
    let canonical = fs::canonicalize(&candidate)
        .map_err(|_| format!("CODE_TARGET does not exist: {}", candidate.display()))?;
    if !canonical.is_dir() {
        return Err(format!(
            "CODE_TARGET is not a directory: {}",
            canonical.display()
        ));
    }
    Ok(canonical)
}

pub fn ensure_repo(dir: &Path) -> Result<(), String> {
    if fs::symlink_metadata(dir.join(".git")).is_ok() {
        return Ok(());
    }
    let out = Command::new("git")
        .args(["--git-dir=.git", "init", "--quiet"])
        .current_dir(dir)
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        return Ok(());
    }
    let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
    Err(if err.is_empty() {
        "Failed to initialize frame Git repository".into()
    } else {
        err
    })
}

pub fn verify_git_repo(dir: &Path) -> Result<(), String> {
    let ok = Command::new("git")
        .args(["--no-optional-locks", "rev-parse", "--is-inside-work-tree"])
        .current_dir(dir)
        .output()
        .is_ok_and(|out| out.status.success());
    if ok {
        Ok(())
    } else {
        Err(format!(
            "CODE_TARGET is not a Git repository: {}",
            dir.display()
        ))
    }
}

fn configured_code_target(ctx: &FrameCtx) -> Option<String> {
    if let Some(raw) = non_empty_env("CODE_TARGET").filter(|v| !v.trim().is_empty()) {
        return Some(raw);
    }
    let varlock = ctx.root.join("node_modules/.bin/varlock");
    if !varlock.is_file() {
        return None;
    }
    let has_local_key = [".env", ".env.schema"].iter().any(|name| {
        fs::read_to_string(ctx.dir.join(name))
            .ok()
            .is_some_and(|text| {
                text.lines().any(|line| {
                    let trimmed = line.trim();
                    !trimmed.starts_with('#')
                        && trimmed
                            .split_once('=')
                            .is_some_and(|(k, _)| k.trim() == "CODE_TARGET")
                })
            })
    });
    if !has_local_key {
        return None;
    }
    Command::new(varlock)
        .args(["run", "--", "printenv", "CODE_TARGET"])
        .current_dir(&ctx.dir)
        .env_remove("CODE_TARGET")
        .output()
        .ok()
        .filter(|out| out.status.success())
        .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
        .filter(|v| !v.is_empty())
}

fn select_repo(ctx: &FrameCtx) -> Result<Option<SelectedRepo>, String> {
    let Some(raw) = configured_code_target(ctx) else {
        ensure_repo(&ctx.dir)?;
        return Ok(Some(SelectedRepo {
            dir: ctx.dir.clone(),
            label: None,
        }));
    };
    let target = resolve_code_target(&ctx.dir, &raw)?;
    if target == ctx.dir {
        ensure_repo(&ctx.dir)?;
        return Ok(Some(SelectedRepo {
            dir: ctx.dir.clone(),
            label: None,
        }));
    }
    let display = target.to_string_lossy().into_owned();
    match pick_repository(&ctx.id, &display)? {
        None => Ok(None),
        Some(RepoChoice::Frame) => {
            ensure_repo(&ctx.dir)?;
            Ok(Some(SelectedRepo {
                dir: ctx.dir.clone(),
                label: None,
            }))
        }
        Some(RepoChoice::CodeTarget) => {
            verify_git_repo(&target)?;
            Ok(Some(SelectedRepo {
                dir: target,
                label: Some(display),
            }))
        }
    }
}

fn git_stdout(dir: &Path, args: &[&str]) -> Option<String> {
    let out = Command::new("git")
        .arg("--no-optional-locks")
        .args(args)
        .current_dir(dir)
        .output()
        .ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn is_ancestor(dir: &Path, ancestor: &str, descendant: &str) -> bool {
    Command::new("git")
        .args([
            "--no-optional-locks",
            "merge-base",
            "--is-ancestor",
            ancestor,
            descendant,
        ])
        .current_dir(dir)
        .status()
        .is_ok_and(|s| s.success())
}

pub fn head_sha(dir: &Path) -> Option<String> {
    git_stdout(dir, &["rev-parse", "--verify", "--quiet", "HEAD"]).filter(|s| !s.is_empty())
}

pub fn worktree_dirty(dir: &Path) -> bool {
    git_stdout(dir, &["status", "--porcelain"]).is_some_and(|s| !s.is_empty())
}

fn log_lines(dir: &Path, args: &[&str]) -> Vec<String> {
    git_stdout(dir, args)
        .map(|text| {
            text.lines()
                .map(str::trim)
                .filter(|line| !line.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

pub fn commits_since(dir: &Path, before: Option<&str>, after: Option<&str>) -> Vec<String> {
    let Some(head) = after else {
        return Vec::new();
    };
    let Some(prev) = before else {
        return log_lines(dir, &["log", "--reverse", "--format=%h %s", head]);
    };
    if prev == head || is_ancestor(dir, head, prev) {
        return Vec::new();
    }
    if is_ancestor(dir, prev, head) {
        let range = format!("{prev}..{head}");
        return log_lines(dir, &["log", "--reverse", "--format=%h %s", &range]);
    }
    log_lines(dir, &["log", "-n", "1", "--format=%h %s", head])
}

fn set_pane_dirty(pane: &str, dirty: bool) {
    let args: &[&str] = if dirty {
        &[
            "set-option",
            "-w",
            "-t",
            pane,
            "@philby_git_dirty",
            "1",
            ";",
            "if-shell",
            "-t",
            pane,
            "-F",
            "#{session_attached}",
            "refresh-client -S",
        ]
    } else {
        &[
            "set-option",
            "-wu",
            "-t",
            pane,
            "@philby_git_dirty",
            ";",
            "if-shell",
            "-t",
            pane,
            "-F",
            "#{session_attached}",
            "refresh-client -S",
        ]
    };
    let _ = Command::new("tmux").args(args).status();
}

fn sync_dirty(dir: &Path, pane: Option<&str>, previous: &mut Option<bool>) {
    let Some(target) = pane else {
        return;
    };
    let dirty = worktree_dirty(dir);
    if *previous != Some(dirty) {
        set_pane_dirty(target, dirty);
        *previous = Some(dirty);
    }
}

fn wait_lazygit(
    child: &mut Child,
    dir: &Path,
    pane: Option<&str>,
    previous: &mut Option<bool>,
) -> Result<ExitStatus, String> {
    let mut ticks: u8 = 0;
    loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            return Ok(status);
        }
        thread::sleep(Duration::from_millis(100));
        ticks = ticks.wrapping_add(1);
        if ticks.is_multiple_of(10) {
            sync_dirty(dir, pane, previous);
        }
    }
}

fn run_lazygit(dir: &Path) -> Result<ExitStatus, String> {
    let pane = non_empty_env("TMUX").and_then(|_| non_empty_env("TMUX_PANE"));
    let mut previous = None;
    sync_dirty(dir, pane.as_deref(), &mut previous);
    let mut child = Command::new("lazygit")
        .current_dir(dir)
        .spawn()
        .map_err(|e| format!("Failed to start lazygit: {e}"))?;
    wait_lazygit(&mut child, dir, pane.as_deref(), &mut previous)
}

fn record_commits(ctx: &FrameCtx, repo_label: Option<&str>, commits: &[String]) {
    if commits.is_empty() {
        return;
    }
    let payload = match repo_label {
        Some(repo) => json!({ "op": "git-commit", "repo": repo, "commits": commits }),
        None => json!({ "op": "git-commit", "commits": commits }),
    };
    let _ = ipc_request(&frame_socket(&ctx.frames, &ctx.id), &payload);
}

fn return_to_frame(ctx: &FrameCtx) {
    if non_empty_env("TMUX").is_none() {
        return;
    }
    let server = tmux_server_name(&ctx.frames);
    if let Ok(Some(window)) = owner_window(&server, &ctx.root, &ctx.id) {
        let _ = tmux(&server, &ctx.root, &["select-window", "-t", &window], true);
    }
}

pub fn run_git_view() -> Result<(), String> {
    let ctx = owning_frame()?;
    let Some(repo) = select_repo(&ctx)? else {
        return_to_frame(&ctx);
        return Ok(());
    };
    let before = head_sha(&repo.dir);
    let status = run_lazygit(&repo.dir)?;
    let after = head_sha(&repo.dir);
    let commits = commits_since(&repo.dir, before.as_deref(), after.as_deref());
    record_commits(&ctx, repo.label.as_deref(), &commits);
    if status.success() {
        return_to_frame(&ctx);
        return Ok(());
    }
    process::exit(status.code().unwrap_or(1));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_repo(label: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir =
            env::temp_dir().join(format!("philby-git-view-{label}-{}-{stamp}", process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn git(dir: &Path, args: &[&str]) {
        let status = Command::new("git")
            .args([
                "-c",
                "user.name=Operator",
                "-c",
                "user.email=op@example.com",
            ])
            .args(args)
            .current_dir(dir)
            .status()
            .unwrap();
        assert!(status.success());
    }

    #[test]
    fn resolves_and_validates_code_target_paths() {
        let base = temp_repo("target");
        let external = base.join("external");
        fs::create_dir_all(&external).unwrap();
        assert_eq!(
            resolve_code_target(&base, "external").unwrap(),
            fs::canonicalize(&external).unwrap()
        );
        assert!(verify_git_repo(&external).is_err());
        ensure_repo(&external).unwrap();
        verify_git_repo(&external).unwrap();
        assert!(resolve_code_target(&base, "missing").is_err());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn initializes_repo_and_tracks_dirty_state() {
        let dir = temp_repo("dirty");
        assert!(!dir.join(".git").exists());
        ensure_repo(&dir).unwrap();
        assert!(dir.join(".git").exists());
        assert_eq!(head_sha(&dir), None);
        assert!(!worktree_dirty(&dir));
        fs::write(dir.join(".gitignore"), ".state/\n").unwrap();
        fs::create_dir_all(dir.join(".state")).unwrap();
        fs::write(dir.join(".state/durable.sqlite"), "x").unwrap();
        assert!(worktree_dirty(&dir));
        git(&dir, &["add", ".gitignore"]);
        git(&dir, &["commit", "-q", "-m", "Ignore state"]);
        assert!(!worktree_dirty(&dir));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn collects_initial_and_fast_forward_commits() {
        let dir = temp_repo("commits");
        ensure_repo(&dir).unwrap();
        assert!(commits_since(&dir, None, None).is_empty());
        fs::write(dir.join("SCOPE.md"), "one\n").unwrap();
        git(&dir, &["add", "SCOPE.md"]);
        git(&dir, &["commit", "-q", "-m", "First commit"]);
        let first = head_sha(&dir);
        let initial = commits_since(&dir, None, first.as_deref());
        assert_eq!(initial.len(), 1);
        assert!(initial[0].ends_with(" First commit"));

        fs::write(dir.join("SCOPE.md"), "two\n").unwrap();
        git(&dir, &["commit", "-q", "-am", "Second commit"]);
        fs::write(dir.join("SCOPE.md"), "three\n").unwrap();
        git(&dir, &["commit", "-q", "-am", "Third commit"]);
        let third = head_sha(&dir);
        let added = commits_since(&dir, first.as_deref(), third.as_deref());
        assert_eq!(added.len(), 2);
        assert!(added[0].ends_with(" Second commit"));
        assert!(added[1].ends_with(" Third commit"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn collects_amended_commits_without_reporting_rewinds() {
        let dir = temp_repo("amend");
        ensure_repo(&dir).unwrap();
        fs::write(dir.join("SCOPE.md"), "one\n").unwrap();
        git(&dir, &["add", "SCOPE.md"]);
        git(&dir, &["commit", "-q", "-m", "First commit"]);
        let first = head_sha(&dir);
        fs::write(dir.join("SCOPE.md"), "two\n").unwrap();
        git(&dir, &["commit", "-q", "-am", "Second commit"]);
        let second = head_sha(&dir);
        assert!(commits_since(&dir, second.as_deref(), first.as_deref()).is_empty());

        git(&dir, &["commit", "-q", "--amend", "-m", "Amended second"]);
        let amended = head_sha(&dir);
        let rewritten = commits_since(&dir, second.as_deref(), amended.as_deref());
        assert_eq!(rewritten.len(), 1);
        assert!(rewritten[0].ends_with(" Amended second"));
        fs::remove_dir_all(dir).unwrap();
    }
}
