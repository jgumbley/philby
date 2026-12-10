use chrono::{DateTime, Utc};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use std::{
    env,
    io::{self, Write},
    path::{Path, PathBuf},
};

fn clip(text: &str, max: usize) -> String {
    let value = text.trim();
    let count = value.chars().count();
    if count > max {
        let prefix: String = value.chars().take(max).collect();
        format!("{prefix}… (+{} chars)", count - max)
    } else {
        value.to_string()
    }
}

fn text_of(content: &Value) -> String {
    if let Some(s) = content.as_str() {
        return s.trim().to_string();
    }
    if let Some(arr) = content.as_array() {
        let parts: Vec<String> = arr
            .iter()
            .map(|part| {
                let kind = part.get("type").and_then(Value::as_str).unwrap_or("");
                if kind == "text" {
                    part.get("text")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string()
                } else {
                    format!("[{kind}]")
                }
            })
            .collect();
        return parts.join("\n").trim().to_string();
    }
    String::new()
}

fn header(id: i64, label: &str, timestamp: Option<f64>) -> String {
    let time = timestamp
        .filter(|t| t.is_finite())
        .and_then(|ms| DateTime::<Utc>::from_timestamp_millis(ms as i64))
        .map(|dt| dt.format("%Y-%m-%d %H:%M").to_string())
        .unwrap_or_default();
    if time.is_empty() {
        format!("[#{id} {label}]")
    } else {
        format!("[#{id} {time} {label}]")
    }
}

fn render_assistant_lines(message: &Value) -> Vec<String> {
    let mut lines = Vec::new();
    let parts = message
        .get("content")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    for part in parts {
        match part.get("type").and_then(Value::as_str) {
            Some("text") => {
                let text = part
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                if !text.is_empty() {
                    lines.push(text.to_string());
                }
            }
            Some("toolCall") => {
                let name = part.get("name").and_then(Value::as_str).unwrap_or("");
                let args = part
                    .get("arguments")
                    .map(|a| serde_json::to_string(a).unwrap_or_default())
                    .unwrap_or_default();
                lines.push(format!("> {name} {}", clip(&args, 200)));
            }
            _ => {}
        }
    }
    if let Some(err) = message.get("errorMessage").and_then(Value::as_str) {
        if !err.is_empty() {
            lines.push(format!("! {err}"));
        }
    }
    lines
}

fn render_tool_result(entry_id: i64, message: &Value, ts: Option<f64>, content: &Value) -> String {
    let tool_name = message
        .get("toolName")
        .and_then(Value::as_str)
        .unwrap_or("");
    let is_error = message
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let label = format!("tool:{tool_name}{}", if is_error { " error" } else { "" });
    let collapsed = text_of(content)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let body = clip(&collapsed, 400);
    let hdr = header(entry_id, &label, ts);
    if body.is_empty() {
        hdr
    } else {
        format!("{hdr} {body}")
    }
}

fn render_message(entry_id: i64, kind: &str, message: &Value) -> Option<String> {
    let role = message.get("role").and_then(Value::as_str).unwrap_or("");
    let ts = message.get("timestamp").and_then(Value::as_f64);
    let content = message.get("content").unwrap_or(&Value::Null);
    match role {
        "user" => {
            let label = match kind {
                "pi.compaction" => "compaction",
                "philby.command" => "command",
                _ => "user",
            };
            let body = text_of(content);
            let hdr = header(entry_id, label, ts);
            Some(if body.is_empty() {
                hdr
            } else {
                format!("{hdr}\n{body}")
            })
        }
        "assistant" => {
            let lines = render_assistant_lines(message);
            (!lines.is_empty()).then(|| {
                format!(
                    "{}\n{}",
                    header(entry_id, "assistant", ts),
                    lines.join("\n")
                )
            })
        }
        "toolResult" => Some(render_tool_result(entry_id, message, ts, content)),
        _ => None,
    }
}

fn append_entry(entry: &Value, session: &mut usize, blocks: &mut Vec<String>) {
    let kind = entry.get("kind").and_then(Value::as_str).unwrap_or("");
    let entry_id = entry.get("id").and_then(Value::as_i64).unwrap_or(0);
    if kind == "pi.system" {
        return;
    }
    let messages = entry
        .get("model")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    if kind == "pi.reset" {
        *session += 1;
        blocks.push(format!("--- session {session} (reset #{entry_id}) ---"));
        for message in messages
            .iter()
            .filter(|m| m.get("role").and_then(Value::as_str) == Some("user"))
        {
            let body = text_of(message.get("content").unwrap_or(&Value::Null));
            if !body.is_empty() {
                let ts = message.get("timestamp").and_then(Value::as_f64);
                blocks.push(format!("{}\n{body}", header(entry_id, "handoff", ts)));
            }
        }
        return;
    }
    for message in messages {
        if message.get("role").and_then(Value::as_str) == Some("system") {
            continue;
        }
        if *session == 0 {
            *session = 1;
            blocks.push("--- session 1 ---".into());
        }
        if let Some(block) = render_message(entry_id, kind, message) {
            blocks.push(block);
        }
    }
}

pub fn render_history(database: &Path) -> Result<String, String> {
    if !database.exists() {
        return Err(format!(
            "History database not found: {}",
            database.display()
        ));
    }
    let conn = Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    let root: Option<i64> = conn
        .query_row(
            "SELECT id FROM conversations WHERE owner_conversation_id IS NULL ORDER BY id ASC LIMIT 1",
            [],
            |row| row.get(0),
        )
        .ok();
    let Some(root_id) = root else {
        return Ok(String::new());
    };
    let mut stmt = conn
        .prepare("SELECT record FROM entries WHERE conversation_id = ?1 ORDER BY id ASC")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([root_id], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?;

    let mut blocks: Vec<String> = Vec::new();
    let mut session: usize = 0;
    for row in rows {
        let record_str = row.map_err(|e| e.to_string())?;
        let entry: Value = serde_json::from_str(&record_str).map_err(|e| e.to_string())?;
        append_entry(&entry, &mut session, &mut blocks);
    }
    Ok(if blocks.is_empty() {
        String::new()
    } else {
        format!("{}\n", blocks.join("\n\n"))
    })
}

pub fn run_history(database: Option<&Path>) -> Result<(), String> {
    let db_path = if let Some(path) = database {
        path.to_path_buf()
    } else {
        let id = env::var("id")
            .ok()
            .filter(|v| !v.is_empty())
            .or_else(|| env::var("PHILBY_FRAME").ok().filter(|v| !v.is_empty()))
            .ok_or("Run history from a frame or supply id=<frame>")?;
        let root = env::var("PHILBY_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|_| env::current_dir().unwrap_or_default());
        let frames_root = env::var("PHILBY_FRAMES_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| root.join("frames"));
        frames_root.join(id).join(".state").join("durable.sqlite")
    };
    let output = render_history(&db_path)?;
    let mut stdout = io::stdout();
    if let Err(err) = stdout.write_all(output.as_bytes()) {
        if err.kind() == io::ErrorKind::BrokenPipe {
            return Ok(());
        }
        return Err(err.to_string());
    }
    Ok(())
}
