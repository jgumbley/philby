use std::{
    cmp::Reverse,
    io::{self, Read},
    process::Command,
    time::{Duration, Instant},
};

struct Window<'a> {
    id: &'a str,
    active: bool,
    frame: &'a str,
    agent: &'a str,
    view: &'a str,
    picker: bool,
    updated: i64,
}

fn window(line: &str) -> Result<Window<'_>, String> {
    let fields: Vec<_> = line.split('\t').collect();
    let [id, active, frame, agent, view, picker, updated] = fields[..] else {
        return Err("Invalid activity window listing".into());
    };
    Ok(Window {
        id,
        active: active == "1",
        frame,
        agent,
        view,
        picker: picker == "1" && frame.is_empty(),
        updated: updated.parse::<i64>().map_err(|e| e.to_string())?,
    })
}

fn promote(windows: &mut [Window<'_>], pane: &str, time: i64) -> Vec<String> {
    let Some(source) = windows.iter().find(|w| w.agent == pane || w.view == pane) else {
        return Vec::new();
    };
    let frame = source.frame;
    let mut commands = Vec::new();
    for w in windows {
        if w.frame == frame && (!w.agent.is_empty() || w.view == pane) && w.updated < time {
            w.updated = time;
            commands.push(format!("set -wt {} @philby_updated {time}", w.id));
        }
    }
    commands
}

fn reorder(windows: &[Window<'_>]) -> Vec<String> {
    let mut desired: Vec<_> = windows.iter().enumerate().collect();
    desired.sort_by_cached_key(|&(index, w)| {
        let group = windows
            .iter()
            .position(|other| other.frame == w.frame && !other.agent.is_empty())
            .unwrap_or(index);
        (
            w.picker,
            Reverse(windows[group].updated),
            group,
            w.agent.is_empty(),
            Reverse(w.updated),
        )
    });
    let mut current: Vec<_> = windows.iter().map(|w| w.id).collect();
    let mut commands = Vec::new();
    for (i, (_, w)) in desired.iter().enumerate() {
        if current[i] == w.id {
            continue;
        }
        let j = current.iter().position(|id| *id == w.id).unwrap();
        commands.push(format!("swap-window -s {} -t {}", w.id, current[i]));
        current.swap(i, j);
    }
    if !commands.is_empty() {
        if let Some(active) = windows.iter().find(|w| w.active) {
            commands.push(format!("select-window -t {}", active.id));
        }
    }
    commands
}

fn tmux(socket: &str, args: &[&str]) -> Result<String, String> {
    let out = Command::new("tmux")
        .args(["-L", socket])
        .args(args)
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).into_owned());
    }
    String::from_utf8(out.stdout).map_err(|e| e.to_string())
}

pub fn arrange(socket: &str, pane: &str) -> Result<(), String> {
    update(socket, pane, chrono::Utc::now().timestamp_micros())
}

fn update(socket: &str, pane: &str, time: i64) -> Result<(), String> {
    let stamp = "#{?@philby_updated,#{@philby_updated},0}";
    let format = format!("#{{window_id}}\t#{{window_active}}\t#{{@philby_frame}}\t#{{@philby_agent}}\t#{{@philby_view}}\t#{{==:#{{window_name}},+}}\t{stamp}");
    loop {
        let list = tmux(socket, &["list-windows", "-t", "=philby", "-F", &format])?;
        let mut windows = list.lines().map(window).collect::<Result<Vec<_>, _>>()?;
        let snapshot: String = windows
            .iter()
            .map(|w| format!("{}{}:{}|", w.id, u8::from(w.active), w.updated))
            .collect();
        let mut commands = Vec::new();
        if !pane.is_empty() {
            commands = promote(&mut windows, pane, time);
        }
        commands.extend(reorder(&windows));
        if commands.is_empty() {
            return Ok(());
        }
        let guard = format!("#{{==:#{{W:#{{window_id}}#{{window_active}}:{stamp}|}},{snapshot}}}");
        let result = tmux(
            socket,
            &[
                "if-shell",
                "-F",
                "-t",
                "philby:",
                &guard,
                &commands.join(" ; "),
                "display-message -p changed",
            ],
        )?;
        if result.trim() != "changed" {
            return Ok(());
        }
    }
}

pub fn watch(socket: &str, pane: &str) -> Result<(), String> {
    let mut input = io::stdin().lock();
    let mut buf = [0; 65536];
    let mut next = Instant::now();
    while input.read(&mut buf).map_err(|e| e.to_string())? != 0 {
        let mut last = chrono::Utc::now().timestamp_micros();
        while Instant::now() < next && crate::terminal::readable(next - Instant::now())? {
            if input.read(&mut buf).map_err(|e| e.to_string())? == 0 {
                return Ok(());
            }
            last = chrono::Utc::now().timestamp_micros();
        }
        update(socket, pane, last)?;
        next = Instant::now() + Duration::from_millis(300);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn delayed_output_cannot_overtake_a_newer_response() {
        let mut windows = [
            window("@0\t1\talpha\t%0\t\t0\t30").unwrap(),
            window("@1\t0\tbeta\t%1\t\t0\t10").unwrap(),
            window("@2\t0\tbeta\t\t%2\t0\t10").unwrap(),
        ];
        promote(&mut windows, "%2", 20);
        assert_eq!(windows[1].updated, 20);
        assert!(reorder(&windows).is_empty());
        promote(&mut windows, "%2", 40);
        assert!(!reorder(&windows).is_empty());
    }
}
