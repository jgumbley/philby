use std::{
    env,
    ffi::{OsStr, OsString},
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;

use crate::{page::Page, storage, Result};

const BASE64URL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

pub struct FrameEditor {
    frame: PathBuf,
    makefile: PathBuf,
    panes: PathBuf,
    tmux_frame: Option<OsString>,
}

fn named(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
}

fn action_page(page: &str) -> bool {
    named(page) && !page.contains("..") && !page.ends_with('.')
}

fn validate_action(page: &str, name: &str) -> Result<()> {
    if !named(name) || name.starts_with(['-', '.']) {
        return Err("Supply a named Make target".into());
    }
    if !action_page(page) {
        return Err("Action requires a simple page filename".into());
    }
    Ok(())
}

fn action_target(page: &str, name: &str) -> Result<String> {
    validate_action(page, name)?;
    Ok(format!("wiki-action-{page}..{name}"))
}

impl FrameEditor {
    pub fn from_env() -> Option<Self> {
        let id = env::var_os("PHILBY_FRAME").filter(|id| !id.is_empty())?;
        let root = PathBuf::from(env::var_os("PHILBY_ROOT")?);
        Some(Self {
            frame: PathBuf::from(env::var_os("PHILBY_FRAMES_DIR")?).join(&id),
            makefile: root.join("shared/Makefile"),
            panes: root.join("target/release/panes"),
            tmux_frame: env::var_os("TMUX").filter(|v| !v.is_empty()).map(|_| id),
        })
    }

    pub fn open(&self, root: &Path, page: &Page) -> Result<()> {
        let file = storage::path(root, page.path())?
            .canonicalize()
            .map_err(|error| error.to_string())?;
        let path = file.to_string_lossy();
        let pane = wiki_pane("edit", &page.name, &path);
        let target = format!("wiki-edit-{}", encode_base64url(path.as_bytes()));
        self.launch(&pane, &target)
    }

    pub fn action(&self, page: &Page, name: &str) -> Result<()> {
        let target = action_target(&page.name, name)?;
        let pane = wiki_pane("action", &format!("{name}-{}", page.name), &target);
        self.launch(&pane, &target)
    }

    pub fn send_action(&self, page: &Page, name: &str) -> Result<()> {
        validate_action(&page.name, name)?;
        send_input_with(&self.panes, &action_prompt(page, name))?;
        if let Some(frame) = &self.tmux_frame {
            focus_window(frame);
        }
        Ok(())
    }

    fn launch(&self, pane: &str, target: &str) -> Result<()> {
        let output = self.start_pane(pane, target)?;
        if !output.status.success() {
            return Err(launch_error(&output.stderr, output.status));
        }
        if self.tmux_frame.is_some() {
            let stdout = String::from_utf8_lossy(&output.stdout);
            if let Some(pane) = extract_json_string(&stdout, "pane") {
                focus_window(pane);
            }
        }
        Ok(())
    }

    fn start_pane(&self, pane: &str, target: &str) -> Result<std::process::Output> {
        Command::new("make")
            .current_dir(&self.frame)
            .args(["--no-print-directory", "-s", "-f"])
            .arg(&self.makefile)
            .arg("pane-start")
            .env("PANE", pane)
            .env("TARGET", target)
            .env("PANE_SOURCE", "shared")
            .env("PANE_LOG", "0")
            .env_remove("id")
            .env_remove("MAKEFLAGS")
            .env_remove("MFLAGS")
            .env_remove("MAKEOVERRIDES")
            .output()
            .map_err(|error| format!("Could not launch pane: {error}"))
    }
}

pub fn run_from_env() -> Result<()> {
    let encoded = env::var("EDIT_PATH")
        .ok()
        .filter(|value| !value.is_empty())
        .ok_or("Missing EDIT_PATH")?;
    let file = decode_base64url(&encoded)?;
    let before = fs::read(&file).unwrap_or_default();
    let status = Command::new("nvim")
        .args(["--", &file])
        .status()
        .map_err(|error| format!("Could not launch nvim: {error}"))?;
    if !status.success() {
        return Err(format!("nvim exited with {status}"));
    }
    notify_edit_diff(&file, &before)
}

fn launch_error(stderr: &[u8], status: std::process::ExitStatus) -> String {
    String::from_utf8_lossy(stderr)
        .lines()
        .find(|line| !line.trim().is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("Pane launch failed ({status})"))
}

fn focus_window(target: impl AsRef<OsStr>) {
    let _ = Command::new("tmux")
        .args(["select-window", "-t"])
        .arg(target)
        .status();
}

fn extract_json_string<'a>(json: &'a str, key: &str) -> Option<&'a str> {
    let needle = format!("\"{key}\":\"");
    let start = json.find(&needle)? + needle.len();
    let rest = &json[start..];
    let end = rest.find('"')?;
    Some(&rest[..end])
}

fn notify_edit_diff(file: &str, before: &[u8]) -> Result<()> {
    let after = fs::read(file).unwrap_or_default();
    if before == after {
        return Ok(());
    }
    let label = display_edit_path(file);
    let Some(diff) = unified_diff(&label, before, &after)? else {
        return Ok(());
    };
    send_frame_input(&edit_diff_prompt(&label, &diff))
}

fn display_edit_path(file: &str) -> String {
    let Some(frame) = frame_dir_from_env() else {
        return file.to_string();
    };
    Path::new(file)
        .strip_prefix(frame)
        .map(|rel| rel.to_string_lossy().into_owned())
        .unwrap_or_else(|_| file.to_string())
}

fn frame_dir_from_env() -> Option<PathBuf> {
    let id = env::var_os("PHILBY_FRAME").filter(|value| !value.is_empty())?;
    let frames = env::var_os("PHILBY_FRAMES_DIR").filter(|value| !value.is_empty())?;
    Some(PathBuf::from(frames).join(id))
}

fn write_temp(bytes: &[u8]) -> Result<NamedTempFile> {
    let mut file = NamedTempFile::new().map_err(|error| error.to_string())?;
    file.write_all(bytes).map_err(|error| error.to_string())?;
    Ok(file)
}

fn unified_diff(label: &str, before: &[u8], after: &[u8]) -> Result<Option<String>> {
    if before == after {
        return Ok(None);
    }
    let old_file = write_temp(before)?;
    let new_file = write_temp(after)?;
    let output = Command::new("diff")
        .args([
            "-u",
            "--label",
            &format!("a/{label}"),
            "--label",
            &format!("b/{label}"),
        ])
        .arg(old_file.path())
        .arg(new_file.path())
        .output()
        .map_err(|error| error.to_string())?;
    diff_result(output)
}

fn diff_result(output: std::process::Output) -> Result<Option<String>> {
    match output.status.code() {
        Some(0) => Ok(None),
        Some(1) => Ok(Some(String::from_utf8_lossy(&output.stdout).into_owned())),
        _ => Err(String::from_utf8_lossy(&output.stderr).trim().to_string()),
    }
}

fn action_prompt(page: &Page, name: &str) -> String {
    format!(
        "Wiki action `{name}` triggered from `{}` (`PAGE={}`): run `make {name} PAGE={}` and display the resulting single image inline in this frame with `show_image`.",
        page.path(),
        page.name,
        page.name
    )
}

fn edit_diff_prompt(label: &str, diff: &str) -> String {
    format!(
        "Edited wiki page `{label}`:\n\n```diff\n{}\n```\n\nPlease review this diff and suggest any improvements, follow-ups, or related wiki updates.",
        diff.trim_end()
    )
}

fn finish_input(mut child: std::process::Child, content: &str) -> Result<()> {
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(content.as_bytes())
            .map_err(|error| error.to_string())?;
    }
    let status = child.wait().map_err(|error| error.to_string())?;
    status
        .success()
        .then_some(())
        .ok_or_else(|| format!("Frame notification failed ({status})"))
}

fn send_input_with(panes: &Path, content: &str) -> Result<()> {
    let child = Command::new(panes)
        .arg("input")
        .stdin(Stdio::piped())
        .spawn()
        .map_err(|error| format!("Could not notify frame: {error}"))?;
    finish_input(child, content)
}

fn send_frame_input(content: &str) -> Result<()> {
    let root = env::var_os("PHILBY_ROOT").ok_or("Missing PHILBY_ROOT")?;
    send_input_with(&PathBuf::from(root).join("target/release/panes"), content)
}

fn wiki_pane(kind: &str, label: &str, identity: &str) -> String {
    let prefix = format!("wiki-{kind}-");
    let suffix = short_hash(identity);
    let mut slug = label
        .split(|ch: char| !ch.is_ascii_alphanumeric())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-")
        .to_ascii_lowercase();
    if slug.is_empty() {
        slug.push_str("page");
    }
    slug.truncate(64 - prefix.len() - suffix.len() - 1);
    format!("{prefix}{}-{suffix}", slug.trim_end_matches('-'))
}

fn short_hash(value: &str) -> String {
    let digest = Sha256::digest(value.as_bytes());
    digest
        .iter()
        .take(6)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn encode_base64url(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        encode_chunk(chunk, &mut out);
    }
    out
}

fn encode_chunk(chunk: &[u8], out: &mut String) {
    let b0 = chunk[0] as u32;
    let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
    let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
    let combined = (b0 << 16) | (b1 << 8) | b2;
    out.push(BASE64URL[((combined >> 18) & 0x3f) as usize] as char);
    out.push(BASE64URL[((combined >> 12) & 0x3f) as usize] as char);
    if chunk.len() > 1 {
        out.push(BASE64URL[((combined >> 6) & 0x3f) as usize] as char);
    }
    if chunk.len() > 2 {
        out.push(BASE64URL[(combined & 0x3f) as usize] as char);
    }
}

fn decode_base64url(input: &str) -> Result<String> {
    let bytes = input.as_bytes();
    if bytes.len() % 4 == 1 {
        return Err("Invalid base64url length".into());
    }
    let mut out = Vec::with_capacity(bytes.len() * 3 / 4);
    for chunk in bytes.chunks(4) {
        decode_chunk(chunk, &mut out)?;
    }
    String::from_utf8(out).map_err(|error| error.to_string())
}

fn decode_chunk(chunk: &[u8], out: &mut Vec<u8>) -> Result<()> {
    let a = decode_byte(chunk[0])?;
    let b = decode_byte(chunk[1])?;
    out.push((a << 2) | (b >> 4));
    decode_tail(&chunk[2..], b, out)
}

fn decode_tail(rest: &[u8], b: u8, out: &mut Vec<u8>) -> Result<()> {
    let Some(&c_raw) = rest.first() else {
        return Ok(());
    };
    let c = decode_byte(c_raw)?;
    out.push((b << 4) | (c >> 2));
    if let Some(&d_raw) = rest.get(1) {
        out.push((c << 6) | decode_byte(d_raw)?);
    }
    Ok(())
}

fn decode_byte(byte: u8) -> Result<u8> {
    BASE64URL
        .iter()
        .position(|&candidate| candidate == byte)
        .map(|index| index as u8)
        .ok_or_else(|| "Invalid base64url byte".into())
}

#[cfg(test)]
mod tests {
    use super::{
        decode_base64url, edit_diff_prompt, encode_base64url, extract_json_string, unified_diff,
        FrameEditor, Page,
    };
    use std::{fs, path::Path};

    fn test_editor(frame: &Path, makefile: &str) -> FrameEditor {
        FrameEditor {
            frame: frame.to_owned(),
            makefile: frame.join(makefile),
            panes: frame.join("panes"),
            tmux_frame: None,
        }
    }

    #[test]
    fn wiki_panes_bound_labels_and_distinguish_identical_page_names() {
        let label = "A".repeat(100);
        let pane = super::wiki_pane("action", &label, "first");
        assert_eq!(pane.len(), 64);
        assert_ne!(pane, super::wiki_pane("action", &label, "second"));
        assert!(super::wiki_pane("edit", "中文", "path").starts_with("wiki-edit-page-"));
    }

    #[test]
    fn actions_dispatch_frame_targets_with_page_context() {
        let frame = tempfile::tempdir().unwrap();
        let editor = test_editor(frame.path(), "launcher.mk");
        let panes = Path::new(env!("CARGO_MANIFEST_DIR")).join("../panes/Makefile");
        fs::write(
            &editor.makefile,
            format!(
                "pane-start:\n\t@printenv PANE > pane\n\t@$(MAKE) -f '{}' \"$$TARGET\"\n",
                panes.display()
            ),
        )
        .unwrap();
        fs::write(
            frame.path().join("Makefile"),
            "moment-open another:\n\t@echo $@ $(PAGE) > result\n",
        )
        .unwrap();
        let page = Page::parse("pages", "moment-bank-turn".into(), String::new()).unwrap();
        for name in ["moment-open", "another"] {
            editor.action(&page, name).unwrap();
            let pane = fs::read_to_string(frame.path().join("pane")).unwrap();
            assert!(pane.starts_with(&format!("wiki-action-{name}-moment-bank-turn-")));
            assert_eq!(
                fs::read_to_string(frame.path().join("result")).unwrap(),
                format!("{name} moment-bank-turn\n")
            );
        }
        for name in [
            "missing", "--eval", ".PHONY", "..foo", "a=b", "a b", "$(bad)", "../test", "",
        ] {
            assert!(editor.action(&page, name).is_err());
        }
    }

    #[test]
    fn editor_starts_a_wiki_edit_pane_with_the_encoded_markdown_path() {
        let frame = tempfile::tempdir().unwrap();
        let root = frame.path().join("wiki");
        let editor = test_editor(frame.path(), "Makefile");
        fs::write(
            &editor.makefile,
            "pane-start:\n\t@printenv PANE > pane\n\t@printenv TARGET > target\n\t@printenv PANE_SOURCE > source\n",
        )
        .unwrap();
        for section in ["pages", "journals"] {
            let page = Page::parse(section, "A score $(literal)".into(), String::new()).unwrap();
            let path = root.join(page.path());
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, "# Score").unwrap();
            editor.open(&root, &page).unwrap();
            let pane = fs::read_to_string(frame.path().join("pane")).unwrap();
            assert!(pane.starts_with("wiki-edit-a-score-literal-"));
            let target = fs::read_to_string(frame.path().join("target")).unwrap();
            let encoded = target.trim_end().strip_prefix("wiki-edit-").unwrap();
            assert_eq!(
                decode_base64url(encoded).unwrap(),
                path.canonicalize().unwrap().to_str().unwrap()
            );
            assert_eq!(
                fs::read_to_string(frame.path().join("source"))
                    .unwrap()
                    .trim_end(),
                "shared"
            );
        }
    }

    #[test]
    fn base64url_and_diff_prompt_helpers_work() {
        let encoded = encode_base64url(b"wiki/pages/note.md");
        assert_eq!(decode_base64url(&encoded).unwrap(), "wiki/pages/note.md");
        assert_eq!(
            extract_json_string("{\"pane\":\"%12\",\"started\":true}", "pane"),
            Some("%12")
        );
        assert_eq!(
            unified_diff("wiki/pages/note.md", b"same\n", b"same\n").unwrap(),
            None
        );
        let diff = unified_diff("wiki/pages/note.md", b"# Old\n", b"# New\n")
            .unwrap()
            .unwrap();
        assert!(diff.contains("-# Old"));
        assert!(diff.contains("+# New"));
        let prompt = edit_diff_prompt("wiki/pages/note.md", &diff);
        assert!(prompt.contains("wiki/pages/note.md"));
        assert!(prompt.contains("```diff"));
    }

    fn executable(path: &Path, script: &str) {
        fs::write(path, format!("#!/bin/sh\n{script}\n")).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    #[test]
    fn frame_action_test_leaves_the_calling_tmux_session_alone() {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("tmux-called");
        executable(&dir.path().join("tmux"), ": > \"$TMUX_CALLED\"");
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .arg("frame_actions_send_input_back_to_the_frame_without_opening_a_pane")
            .env("PATH", format!("{}:/bin:/usr/bin", dir.path().display()))
            .env("PHILBY_FRAME", "background")
            .env("TMUX", format!("{}/missing,0,0", dir.path().display()))
            .env("TMUX_CALLED", &marker)
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
        assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
        assert!(!marker.exists());
    }

    #[test]
    fn frame_actions_send_input_back_to_the_frame_without_opening_a_pane() {
        let frame = tempfile::tempdir().unwrap();
        let editor = test_editor(frame.path(), "missing.mk");
        let captured = frame.path().join("input.txt");
        executable(
            &editor.panes,
            &format!("[ \"$1\" = input ] && cat > '{}'", captured.display()),
        );
        let page = Page::parse("pages", "moment-bank-repose".into(), String::new()).unwrap();
        editor.send_action(&page, "moment-baku").unwrap();
        let text = fs::read_to_string(captured).unwrap();
        assert!(text.contains("make moment-baku PAGE=moment-bank-repose"));
        assert!(text.contains("show_image"));
        assert!(editor.send_action(&page, "../bad").is_err());
    }
}
