mod close;
mod confirm;
mod kitty;
mod pane_run;
mod select;
mod tmux;

use std::{
    env,
    io::{self, Read},
    path::Path,
    process::ExitCode,
};

fn run() -> Result<(), String> {
    let args: Vec<String> = env::args().skip(1).collect();
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    match refs.as_slice() {
        ["encode-kitty", depth] => {
            let depth = depth
                .parse::<usize>()
                .map_err(|_| "Invalid tmux passthrough depth".to_string())?;
            let mut input = String::new();
            io::stdin()
                .read_to_string(&mut input)
                .map_err(|error| error.to_string())?;
            print!("{}", kitty::encode_kitty_command(&input, depth));
        }
        ["editor-document", source, target] => {
            if let Some(doc) = pane_run::editor_document(source, target) {
                print!("{doc}");
            }
        }
        ["resume-editor", pane] => {
            let json =
                serde_json::to_string(&pane_run::resume_editor(pane)).map_err(|e| e.to_string())?;
            print!("{json}");
        }
        ["owner-window", server, root, id] => {
            let json = serde_json::to_string(&tmux::owner_window(server, Path::new(root), id)?)
                .map_err(|e| e.to_string())?;
            print!("{json}");
        }
        ["list-frame-panes", server, root, id] => {
            let json = serde_json::to_string(&tmux::list_frame_panes(server, Path::new(root), id)?)
                .map_err(|e| e.to_string())?;
            print!("{json}");
        }
        ["browser-views", server, root] => {
            let json = serde_json::to_string(&tmux::browser_views(server, Path::new(root))?)
                .map_err(|e| e.to_string())?;
            print!("{json}");
        }
        ["open-shell", server, root] => {
            tmux::open_shell(server, Path::new(root))?;
        }
        ["show-editor-pane", server, root, pane, label] => {
            tmux::show_editor_pane(server, Path::new(root), pane, label)?;
        }
        ["remove-pane", server, root, pane] => {
            tmux::remove_pane(server, Path::new(root), pane)?;
        }
        ["close-process-pane", server, root, pane, source, target, log] => {
            tmux::close_process_pane(server, Path::new(root), pane, source, target, log)?;
        }
        ["close-view", pane] => {
            close::close_view(pane)?;
        }
        ["confirm", title] => {
            if !confirm::confirm(title)? {
                return Err(String::new());
            }
        }
        ["pick-frame"] => {
            select::pick_frame()?;
        }
        ["stop-server", server, root, launch_dir] => {
            tmux::stop_server(server, Path::new(root), Path::new(launch_dir))?;
        }
        _ => return Err("Usage: panes <subcommand> [args...]".into()),
    }
    Ok(())
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            if !error.is_empty() {
                eprintln!("{error}");
            }
            ExitCode::FAILURE
        }
    }
}
