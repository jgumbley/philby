use serde_json::{json, Value};
use std::{
    env,
    fs::{self, File, OpenOptions},
    os::unix::{fs::PermissionsExt, process::CommandExt},
    path::{Path, PathBuf},
    process::Command,
};

use crate::{
    ipc_cli::{
        fetch_panes, ipc_request, non_empty_env, print_json, resolve_frame_id, root_and_frames,
        tmux_server_name, validate_frame_id,
    },
    tmux::{frame_socket, send_key, send_text},
};

const GUARD_PROMPT: &str = "You are an autonomous coding subagent in a Philby frame. Act directly without waiting for user confirmation; complete your task and report your result. Never use git or lg in any way (no git status, diff, add, commit, push, checkout, branch, worktree, or lg). Only the user uses git and commits.";
const BLOCK_SCRIPT: &str = "#!/bin/sh\necho 'subagent: git and lg are disabled' >&2\nexit 126\n";
const REVIEWER_TOOLS: &str = "read,grep,find,ls";
const THINKING_LEVELS: &[&str] = &["off", "minimal", "low", "medium", "high", "xhigh", "max"];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SubagentRole {
    Worker,
    Reviewer,
}

impl SubagentRole {
    fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim() {
            "worker" => Ok(Self::Worker),
            "reviewer" => Ok(Self::Reviewer),
            other => Err(format!(
                "Invalid ROLE={other}; supply ROLE=worker or ROLE=reviewer"
            )),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Worker => "worker",
            Self::Reviewer => "reviewer",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Backend {
    Pi,
    Antigravity,
}

impl Backend {
    fn parse(value: Option<&str>) -> Result<Self, String> {
        match value {
            None | Some("pi") => Ok(Self::Pi),
            Some("antigravity") => Ok(Self::Antigravity),
            Some(other) => Err(format!("Invalid BACKEND={other}; use pi or antigravity")),
        }
    }

    fn read(dir: &Path) -> Result<Self, String> {
        match fs::read_to_string(dir.join("backend")) {
            Ok(value) => Self::parse(Some(value.trim())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::Pi),
            Err(e) => Err(e.to_string()),
        }
    }

    fn setting(self, value: Option<String>, key: &str) -> Option<String> {
        value.or_else(|| match self {
            Self::Pi => non_empty_env(key),
            Self::Antigravity => None,
        })
    }

    fn validate(self, role: SubagentRole, scoped: bool) -> Result<(), String> {
        if self == Self::Antigravity && (role != SubagentRole::Worker || scoped) {
            return Err("Antigravity requires ROLE=worker without SCOPE".into());
        }
        Ok(())
    }
}

struct SubagentSpec {
    role: SubagentRole,
    outcome: Option<String>,
    verify: Option<String>,
    criteria: Option<String>,
    scope: Option<String>,
    model: Option<String>,
    thinking: Option<String>,
    initial_prompt: Option<String>,
    session: PathBuf,
    report: PathBuf,
}

fn parse_thinking(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if THINKING_LEVELS.contains(&trimmed) {
        return Ok(trimmed.to_string());
    }
    Err(format!(
        "Invalid THINKING={trimmed}; supply one of {}",
        THINKING_LEVELS.join(", ")
    ))
}

fn read_text_or_file(file_var: &str, text_var: &str) -> Result<Option<String>, String> {
    if let Some(path) = non_empty_env(file_var) {
        let text = fs::read_to_string(&path).map_err(|e| e.to_string())?;
        return Ok(Some(text));
    }
    Ok(non_empty_env(text_var))
}

fn subagent_dir(frame_dir: &Path, name: &str) -> PathBuf {
    frame_dir.join("panes").join(name)
}

fn sync_optional(path: &Path, value: Option<String>) -> Result<(), String> {
    match value {
        Some(text) => fs::write(path, text).map_err(|e| e.to_string()),
        None => {
            if path.exists() {
                fs::remove_file(path).map_err(|e| e.to_string())?;
            }
            Ok(())
        }
    }
}

fn trimmed(value: Option<String>) -> Option<String> {
    value
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn worker_guards(
    role: SubagentRole,
    outcome: Option<String>,
    verify: Option<String>,
) -> Result<(Option<String>, Option<String>), String> {
    let outcome = trimmed(outcome);
    let verify = trimmed(verify);
    if role == SubagentRole::Worker && outcome.is_none() && verify.is_none() {
        return Err(
            "Supply OUTCOME=<text> or VERIFY=<command> for ROLE=worker subagent-start".into(),
        );
    }
    Ok((outcome, verify))
}

fn validate_model(root: &Path, model: &str) -> Result<(), String> {
    let cli = root.join("dist").join("src").join("cli.js");
    let output = Command::new("node")
        .args(["--disable-warning=ExperimentalWarning"])
        .arg(&cli)
        .args(["validate-model", model])
        .output()
        .map_err(|e| format!("Failed to validate model {model}: {e}"))?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    Err(if stderr.is_empty() {
        format!("Invalid subagent model: {model}")
    } else {
        stderr
    })
}

fn write_subagent_config(dir: &Path, role: SubagentRole, backend: Backend) -> Result<(), String> {
    let scope = non_empty_env("SCOPE");
    backend.validate(role, scope.is_some())?;
    let (outcome, verify) = worker_guards(role, non_empty_env("OUTCOME"), non_empty_env("VERIFY"))?;
    let criteria = read_text_or_file("CRITERIA_FILE", "CRITERIA")?;
    let model = backend.setting(non_empty_env("MODEL"), "SUBAGENT_MODEL");
    if let (Backend::Pi, Some(m)) = (backend, &model) {
        validate_model(&root_and_frames().0, m)?;
    }
    let thinking = backend
        .setting(non_empty_env("THINKING"), "SUBAGENT_THINKING")
        .map(|t| parse_thinking(&t))
        .transpose()?;
    if backend == Backend::Antigravity && thinking.as_deref() == Some("minimal") {
        return Err("Antigravity does not support THINKING=minimal".into());
    }
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    fs::write(dir.join("role"), role.as_str()).map_err(|e| e.to_string())?;
    sync_optional(&dir.join("outcome"), outcome)?;
    sync_optional(&dir.join("verify"), verify)?;
    sync_optional(&dir.join("criteria"), criteria)?;
    sync_optional(&dir.join("scope"), scope)?;
    sync_optional(
        &dir.join("backend"),
        (backend == Backend::Antigravity).then(|| "antigravity".into()),
    )?;
    sync_optional(&dir.join("model"), model)?;
    sync_optional(&dir.join("thinking"), thinking)?;
    sync_optional(
        &dir.join("initial-prompt.txt"),
        read_text_or_file("PROMPT_FILE", "PROMPT")?,
    )
}

fn is_subagent(pane: &Value) -> bool {
    pane["source"] == "shared"
        && pane["name"]
            .as_str()
            .is_some_and(|name| pane["target"] == format!("subagent-{name}"))
}

fn read_role(dir: &Path, name: &str) -> Result<SubagentRole, String> {
    let raw = read_trimmed(&dir.join("role"))
        .ok_or_else(|| format!("Missing subagent role for {name}"))?;
    SubagentRole::parse(&raw)
}

fn prepare_config(
    dir: &Path,
    name: &str,
    requested: (SubagentRole, Backend),
    panes: &[Value],
) -> Result<(), String> {
    let (role, backend) = requested;
    let Some(pane) = panes.iter().find(|pane| pane["name"] == name) else {
        return write_subagent_config(dir, role, backend);
    };
    if !is_subagent(pane) {
        return Err(format!("Pane {name} is not a subagent"));
    }
    if Backend::read(dir)? != backend {
        return Err(format!("Subagent {name} already uses a different backend"));
    }
    let existing = read_role(dir, name)?;
    if existing != role {
        return Err(format!(
            "Subagent {name} already exists with ROLE={}",
            existing.as_str()
        ));
    }
    Ok(())
}

fn acquire_start_lock(dir: &Path, name: &str) -> Result<File, String> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join(".start.lock"))
        .map_err(|e| e.to_string())?;
    file.try_lock()
        .map_err(|_| format!("Subagent {name} start already in progress"))?;
    Ok(file)
}

pub fn run_subagent_start(dest: Option<&str>) -> Result<(), String> {
    let id = resolve_frame_id(dest, "subagent-start")?;
    let name =
        validate_frame_id(&non_empty_env("PANE").ok_or("Supply PANE=<name> for subagent-start")?)?;
    let role_raw =
        non_empty_env("ROLE").ok_or("Supply ROLE=worker or ROLE=reviewer for subagent-start")?;
    let role = SubagentRole::parse(&role_raw)?;
    let (_, frames) = root_and_frames();
    let dir = subagent_dir(&frames.join(&id), &name);
    let _lock = acquire_start_lock(&dir, &name)?;
    let socket = frame_socket(&frames, &id);
    let backend = Backend::parse(non_empty_env("BACKEND").as_deref())?;
    prepare_config(&dir, &name, (role, backend), &fetch_panes(&socket)?)?;
    let op = json!({
        "op": "pane-start",
        "name": name,
        "source": "shared",
        "target": format!("subagent-{name}"),
    });
    let pane = ipc_request(&socket, &op)?;
    let pane_id = pane.get("pane").and_then(Value::as_str).unwrap_or("");
    let started = pane
        .get("started")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut receipt = json!({
        "name": name,
        "role": role.as_str(),
        "pane": pane_id,
        "started": started,
    });
    match backend {
        Backend::Pi => receipt["session"] = json!(dir.join("session.jsonl")),
        Backend::Antigravity => receipt["backend"] = json!("antigravity"),
    }
    if role == SubagentRole::Worker {
        receipt["report"] = Value::String(dir.join("report.md").to_string_lossy().into_owned());
    }
    print_json(&receipt)
}

fn install_block_bin(dir: &Path) -> Result<PathBuf, String> {
    let bin_dir = dir.join(".bin");
    fs::create_dir_all(&bin_dir).map_err(|e| e.to_string())?;
    for tool in ["git", "lg"] {
        let path = bin_dir.join(tool);
        fs::write(&path, BLOCK_SCRIPT).map_err(|e| e.to_string())?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
    }
    Ok(bin_dir)
}

fn read_trimmed(path: &Path) -> Option<String> {
    trimmed(fs::read_to_string(path).ok())
}

fn take_initial_prompt(dir: &Path) -> Option<String> {
    let path = dir.join("initial-prompt.txt");
    let text = read_trimmed(&path)?;
    let _ = fs::remove_file(&path);
    Some(text)
}

fn build_system_prompt(spec: &SubagentSpec) -> String {
    let mut parts = vec![GUARD_PROMPT.to_string()];
    match spec.role {
        SubagentRole::Worker => {
            parts.push(
                "Role: worker. Execute only the defined scope, escalate blockers or unapproved decisions instead of guessing, and use native read/edit/write tools for file changes. State one-line intent immediately before calling edit or write. Use terse verification output unless diagnosing a failure.".into(),
            );
            if let Some(text) = &spec.outcome {
                parts.push(format!("Required outcome: {text}"));
            }
            if let Some(cmd) = &spec.verify {
                parts.push(format!("Required verification command: {cmd}"));
            }
            parts.push(format!(
                "Write your final concise report (changed path:line pointers and verification pass/fail verdict) to {}.",
                spec.report.display()
            ));
        }
        SubagentRole::Reviewer => {
            parts.push(
                "Role: reviewer (read-only). Inspect the target code without modifying files and return concise findings with path:line pointers and a clear pass/fail verdict.".into(),
            );
            if let Some(text) = &spec.criteria {
                parts.push(format!("Review criteria:\n{text}"));
            }
        }
    }
    parts.join("\n\n")
}

fn default_initial_prompt(role: SubagentRole) -> &'static str {
    match role {
        SubagentRole::Worker => {
            "Execute the assigned task now, run the required verification, and write your final report."
        }
        SubagentRole::Reviewer => {
            "Perform the review according to the review criteria now and return concise findings with path:line pointers and a pass/fail verdict."
        }
    }
}

fn build_pi_args(spec: &SubagentSpec, system_prompt: &str) -> Vec<String> {
    let mut args = vec![
        "--session".into(),
        spec.session.to_string_lossy().into_owned(),
    ];
    if let Some(model) = &spec.model {
        args.push("--model".into());
        args.push(model.clone());
    }
    if let Some(thinking) = &spec.thinking {
        args.push("--thinking".into());
        args.push(thinking.clone());
    }
    if spec.role == SubagentRole::Reviewer {
        args.push("--tools".into());
        args.push(REVIEWER_TOOLS.into());
    }
    args.push("--append-system-prompt".into());
    args.push(system_prompt.into());
    let prompt = spec
        .initial_prompt
        .as_deref()
        .unwrap_or_else(|| default_initial_prompt(spec.role));
    args.push(prompt.into());
    args
}

fn antigravity_command(spec: &SubagentSpec, system_prompt: &str) -> Command {
    let mut cmd = Command::new("agy");
    cmd.arg("--dangerously-skip-permissions");
    if let Some(model) = &spec.model {
        cmd.args(["--model", model]);
    }
    if let Some(level) = spec.thinking.as_deref() {
        cmd.args(["--effort", if level == "off" { "none" } else { level }]);
    }
    let prompt = spec
        .initial_prompt
        .as_deref()
        .unwrap_or_else(|| default_initial_prompt(spec.role));
    cmd.arg("--prompt-interactive")
        .arg(format!("{system_prompt}\n\n{prompt}"));
    cmd
}

fn configure_notify_env(
    cmd: &mut Command,
    name: &str,
    spec: &SubagentSpec,
    cwd: &Path,
) -> Option<PathBuf> {
    let (root, frames) = root_and_frames();
    let frame_id = cwd.file_name()?.to_str()?;
    let ext = root.join("shared").join("subagent-notify.mjs");
    if !ext.is_file() {
        return None;
    }
    cmd.env("PHILBY_NOTIFY_SOCKET", frame_socket(&frames, frame_id));
    cmd.env("PHILBY_SUBAGENT_NAME", name);
    cmd.env("PHILBY_SUBAGENT_ROLE", spec.role.as_str());
    cmd.env("PHILBY_SUBAGENT_SESSION", &spec.session);
    if spec.role == SubagentRole::Worker {
        cmd.env("PHILBY_SUBAGENT_REPORT", &spec.report);
    }
    if let Some(scope) = &spec.scope {
        cmd.env("PHILBY_SUBAGENT_SCOPE", scope);
    }
    if let Some(verify) = &spec.verify {
        cmd.env("PHILBY_SUBAGENT_VERIFY", verify);
    }
    Some(ext)
}

pub fn run_subagent_exec(name: &str) -> Result<(), String> {
    let valid = validate_frame_id(name)?;
    let cwd = env::current_dir().map_err(|e| e.to_string())?;
    let dir = subagent_dir(&cwd, &valid);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let role = read_role(&dir, &valid)?;
    let (outcome, verify) = worker_guards(
        role,
        fs::read_to_string(dir.join("outcome")).ok(),
        fs::read_to_string(dir.join("verify")).ok(),
    )?;
    let backend = Backend::read(&dir)?;
    let scope = read_trimmed(&dir.join("scope"));
    backend.validate(role, scope.is_some())?;
    let thinking = backend
        .setting(read_trimmed(&dir.join("thinking")), "SUBAGENT_THINKING")
        .map(|t| parse_thinking(&t))
        .transpose()?;
    let spec = SubagentSpec {
        role,
        outcome,
        verify,
        criteria: read_trimmed(&dir.join("criteria")),
        scope,
        model: backend.setting(read_trimmed(&dir.join("model")), "SUBAGENT_MODEL"),
        thinking,
        initial_prompt: take_initial_prompt(&dir),
        session: dir.join("session.jsonl"),
        report: dir.join("report.md"),
    };
    let bin_dir = install_block_bin(&dir)?;
    let existing_path = env::var("PATH").unwrap_or_default();
    let guarded_path = format!("{}:{existing_path}", bin_dir.display());
    let system_prompt = build_system_prompt(&spec);
    if backend == Backend::Antigravity {
        let err = antigravity_command(&spec, &system_prompt)
            .env("PATH", guarded_path)
            .exec();
        return Err(format!("Failed to exec agy: {err}"));
    }
    let mut args = build_pi_args(&spec, &system_prompt);
    let mut cmd = Command::new("pi");
    cmd.env("PATH", guarded_path);
    if let Some(ext) = configure_notify_env(&mut cmd, &valid, &spec, &cwd) {
        args.splice(0..0, ["-e".into(), ext.to_string_lossy().into_owned()]);
    } else if spec.scope.is_some() {
        return Err("Cannot enforce SCOPE without shared/subagent-notify.mjs".into());
    }
    cmd.args(args);
    let err = cmd.exec();
    Err(format!("Failed to exec pi: {err}"))
}

fn find_subagent<'a>(panes: &'a [Value], selector: &str) -> Result<&'a Value, String> {
    panes
        .iter()
        .find(|pane| {
            pane.get("name").and_then(Value::as_str) == Some(selector)
                || pane.get("pane").and_then(Value::as_str) == Some(selector)
        })
        .filter(|pane| is_subagent(pane))
        .ok_or_else(|| format!("Subagent pane not found: {selector}"))
}

fn find_pane_id(panes: &[Value], selector: &str) -> Result<String, String> {
    find_subagent(panes, selector)?
        .get("pane")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| format!("Subagent pane not found: {selector}"))
}

fn find_pane_name(panes: &[Value], selector: &str) -> Result<String, String> {
    find_subagent(panes, selector)?
        .get("name")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| format!("Subagent pane not found: {selector}"))
}

pub fn run_subagent_stop(dest: Option<&str>) -> Result<(), String> {
    let id = resolve_frame_id(dest, "subagent-stop")?;
    let selector = non_empty_env("PANE").ok_or("Supply PANE=<name> for subagent-stop")?;
    let (_, frames) = root_and_frames();
    let socket = frame_socket(&frames, &id);
    let panes = fetch_panes(&socket)?;
    let name = find_pane_name(&panes, &selector)?;
    let _lock = acquire_start_lock(&subagent_dir(&frames.join(&id), &name), &name)?;
    let value = ipc_request(&socket, &json!({ "op": "pane-stop", "name": name }))?;
    print_json(&value)
}

pub fn run_subagent_send(dest: Option<&str>) -> Result<(), String> {
    let id = resolve_frame_id(dest, "subagent-send")?;
    let selector = non_empty_env("PANE").ok_or("Supply PANE=<name> for subagent-send")?;
    let (root, frames) = root_and_frames();
    let panes = fetch_panes(&frame_socket(&frames, &id))?;
    let pane_id = find_pane_id(&panes, &selector)?;
    let server = tmux_server_name(&frames);
    if let Some(key) = non_empty_env("KEY") {
        send_key(&server, &root, &pane_id, &key)?;
        return print_json(&json!({ "name": selector, "pane": pane_id, "key": key }));
    }
    let text =
        read_text_or_file("PROMPT_FILE", "PROMPT")?.ok_or("Supply PROMPT, PROMPT_FILE, or KEY")?;
    send_text(&server, &root, &pane_id, &text)?;
    print_json(&json!({ "name": selector, "pane": pane_id, "sent": true }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_spec(role: SubagentRole) -> SubagentSpec {
        SubagentSpec {
            role,
            outcome: None,
            verify: None,
            criteria: None,
            scope: None,
            model: Some("gpt-6.3".into()),
            thinking: None,
            initial_prompt: Some("review src/".into()),
            session: PathBuf::from("/tmp/session.jsonl"),
            report: PathBuf::from("/frame/panes/s1/report.md"),
        }
    }

    #[test]
    fn parses_valid_thinking_levels_only() {
        for level in THINKING_LEVELS {
            assert_eq!(parse_thinking(&format!(" {level} ")).unwrap(), *level);
        }
        assert!(parse_thinking("ultra").is_err());
        assert!(parse_thinking("").is_err());
    }

    #[test]
    fn build_pi_args_passes_thinking_when_configured() {
        let mut spec = test_spec(SubagentRole::Worker);
        let args = build_pi_args(&spec, "sys");
        assert!(!args.iter().any(|a| a == "--thinking"));
        spec.thinking = Some("xhigh".into());
        let args = build_pi_args(&spec, "sys");
        assert!(args.windows(2).any(|w| w == ["--thinking", "xhigh"]));
    }

    #[test]
    fn parses_worker_and_reviewer_roles_only() {
        assert_eq!(SubagentRole::parse("worker").unwrap(), SubagentRole::Worker);
        assert_eq!(
            SubagentRole::parse("reviewer").unwrap(),
            SubagentRole::Reviewer
        );
        assert!(SubagentRole::parse("other").is_err());
    }

    #[test]
    fn antigravity_runs_interactive_workers_only() {
        assert_eq!(Backend::parse(None).unwrap(), Backend::Pi);
        assert!(Backend::parse(Some("unknown")).is_err());
        let backend = Backend::parse(Some("antigravity")).unwrap();
        assert!(backend.validate(SubagentRole::Reviewer, false).is_err());
        assert!(backend.validate(SubagentRole::Worker, true).is_err());
        backend.validate(SubagentRole::Worker, false).unwrap();
        let mut spec = test_spec(SubagentRole::Worker);
        spec.model = Some("Gemini Pro".into());
        spec.thinking = Some("off".into());
        let cmd = antigravity_command(&spec, "guard");
        assert_eq!(cmd.get_program(), "agy");
        assert_eq!(
            cmd.get_args().collect::<Vec<_>>(),
            [
                "--dangerously-skip-permissions",
                "--model",
                "Gemini Pro",
                "--effort",
                "none",
                "--prompt-interactive",
                "guard\n\nreview src/"
            ]
        );
    }

    #[test]
    fn worker_requires_outcome_or_verify() {
        let worker = SubagentRole::Worker;
        assert!(worker_guards(worker, None, None).is_err());
        assert!(worker_guards(worker, Some(" \n".into()), Some("\t".into())).is_err());
        assert_eq!(
            worker_guards(worker, Some(" done ".into()), None).unwrap(),
            (Some("done".into()), None)
        );
        assert_eq!(
            worker_guards(worker, Some(" ".into()), Some(" cargo test\n".into())).unwrap(),
            (None, Some("cargo test".into()))
        );
        assert!(worker_guards(SubagentRole::Reviewer, None, None).is_ok());
    }

    fn subagent_pane() -> Value {
        json!({"name":"demo", "pane":"%7", "source":"shared", "target":"subagent-demo"})
    }

    #[test]
    fn existing_subagent_preserves_config_and_rejects_role_changes() {
        let dir = env::temp_dir().join(format!("philby-subagent-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("role"), "worker").unwrap();
        fs::write(dir.join("outcome"), "original").unwrap();
        let panes = [subagent_pane()];
        let check = |role, backend| prepare_config(&dir, "demo", (role, backend), &panes);
        assert!(check(SubagentRole::Reviewer, Backend::Pi).is_err());
        assert!(check(SubagentRole::Worker, Backend::Antigravity).is_err());
        check(SubagentRole::Worker, Backend::Pi).unwrap();
        assert_eq!(fs::read_to_string(dir.join("role")).unwrap(), "worker");
        assert_eq!(fs::read_to_string(dir.join("outcome")).unwrap(), "original");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn send_requires_matching_subagent_by_name_or_id() {
        for selector in ["demo", "%7"] {
            assert_eq!(find_pane_id(&[subagent_pane()], selector).unwrap(), "%7");
            for (key, value) in [
                ("source", "frame"),
                ("target", "subagent-other"),
                ("target", "monitor"),
            ] {
                let mut pane = subagent_pane();
                pane[key] = json!(value);
                assert!(find_pane_id(&[pane], selector).is_err());
            }
        }
    }

    #[test]
    fn reviewer_args_restrict_tools_to_read_only() {
        let args = build_pi_args(&test_spec(SubagentRole::Reviewer), "prompt");
        assert!(args.windows(2).any(|w| w == ["--tools", REVIEWER_TOOLS]));
    }

    #[test]
    fn worker_prompt_includes_outcome_verify_and_report_path() {
        let mut spec = test_spec(SubagentRole::Worker);
        spec.outcome = Some("Add role guard".into());
        spec.verify = Some("cargo test".into());
        let prompt = build_system_prompt(&spec);
        assert!(prompt.contains("Required outcome: Add role guard"));
        assert!(prompt.contains("Required verification command: cargo test"));
        assert!(prompt.contains("/frame/panes/s1/report.md"));
    }

    #[test]
    fn reviewer_prompt_includes_criteria() {
        let mut spec = test_spec(SubagentRole::Reviewer);
        spec.criteria = Some("Check complexity and error handling".into());
        let prompt = build_system_prompt(&spec);
        assert!(prompt.contains("Role: reviewer (read-only)"));
        assert!(prompt.contains("Check complexity and error handling"));
    }

    #[test]
    fn build_pi_args_always_includes_initial_prompt() {
        for role in [SubagentRole::Worker, SubagentRole::Reviewer] {
            let mut spec = test_spec(role);
            spec.initial_prompt = None;
            let args = build_pi_args(&spec, "sys");
            assert_eq!(
                args.last().map(String::as_str),
                Some(default_initial_prompt(role))
            );
        }
        let spec = test_spec(SubagentRole::Reviewer);
        let args = build_pi_args(&spec, "sys");
        assert_eq!(args.last().map(String::as_str), Some("review src/"));
    }
}
