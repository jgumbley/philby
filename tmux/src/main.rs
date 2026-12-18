mod browser;
mod close;
mod confirm;
mod git_picker;
mod git_view;
mod history;
mod ipc_cli;
mod kitty;
mod kitty_route;
mod orchestrate;
mod pane_run;
mod select;
mod subagent;
mod terminal;
mod tmux;

use std::{
    env,
    io::{self, Read},
    path::Path,
    process::ExitCode,
};

fn run_tmux(refs: &[&str]) -> Result<bool, String> {
    match refs {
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
        ["open-shell", server, root] => tmux::open_shell(server, Path::new(root))?,
        ["focus-pane", server, root, pane] => tmux::focus_pane(server, Path::new(root), pane)?,
        ["show-editor-pane", server, root, pane, label] => {
            tmux::show_editor_pane(server, Path::new(root), pane, label)?;
        }
        ["remove-pane", server, root, pane] => tmux::remove_pane(server, Path::new(root), pane)?,
        ["close-process-pane", server, root, pane, source, target, log] => {
            let proc_pane = tmux::ProcessPane {
                pane,
                source,
                target,
                log,
            };
            tmux::close_process_pane(server, Path::new(root), &proc_pane)?;
        }
        ["stop-server", server, root, launch_dir] => {
            tmux::stop_server(server, Path::new(root), Path::new(launch_dir))?;
        }
        _ => return Ok(false),
    }
    Ok(true)
}

fn run_ipc(refs: &[&str]) -> Result<bool, String> {
    match refs {
        ["pane-start"] => ipc_cli::run_pane_start(None)?,
        ["pane-start", id] => ipc_cli::run_pane_start(Some(id))?,
        ["pane-list"] => ipc_cli::run_pane_list(None)?,
        ["pane-list", id] => ipc_cli::run_pane_list(Some(id))?,
        ["pane-stop"] => ipc_cli::run_pane_stop(None)?,
        ["pane-stop", id] => ipc_cli::run_pane_stop(Some(id))?,
        ["edit"] => ipc_cli::run_edit(false)?,
        ["edit", "nvim"] => ipc_cli::run_edit(true)?,
        ["input"] => ipc_cli::run_input(None)?,
        ["input", id] => ipc_cli::run_input(Some(id))?,
        _ => return Ok(false),
    }
    Ok(true)
}

fn run_subagent(refs: &[&str]) -> Result<bool, String> {
    match refs {
        ["subagent-start"] => subagent::run_subagent_start(None)?,
        ["subagent-start", id] => subagent::run_subagent_start(Some(id))?,
        ["subagent-send"] => subagent::run_subagent_send(None)?,
        ["subagent-send", id] => subagent::run_subagent_send(Some(id))?,
        ["subagent-stop"] => subagent::run_subagent_stop(None)?,
        ["subagent-stop", id] => subagent::run_subagent_stop(Some(id))?,
        ["subagent-run", name] => subagent::run_subagent_exec(name)?,
        _ => return Ok(false),
    }
    Ok(true)
}

fn run_terminal(refs: &[&str]) -> Result<bool, String> {
    let result = match refs {
        ["pane-run", path, id, name, target, source, channel] => pane_run::launch(
            path,
            pane_run::Recipe {
                id,
                name,
                target,
                source,
            },
            channel,
        ),
        ["kitty-install"] => kitty::install(),
        ["kitty-install", depth] => depth
            .parse()
            .map_err(|_| "Invalid tmux passthrough depth".to_string())
            .and_then(kitty::install_at_depth),
        ["kitty-passthrough", args @ ..] => kitty_route::run_command(args),
        _ => return Ok(false),
    };
    result.map(|()| true)
}

fn read_stdin_json<T: serde::de::DeserializeOwned>() -> Result<T, String> {
    let mut input = String::new();
    io::stdin()
        .read_to_string(&mut input)
        .map_err(|e| e.to_string())?;
    serde_json::from_str(&input).map_err(|e| e.to_string())
}

fn run_browser(refs: &[&str]) -> Result<bool, String> {
    match refs {
        ["open-browser"] => {
            let req: browser::OpenBrowserRequest = read_stdin_json()?;
            let res = browser::open_browser(&req)?;
            print!(
                "{}",
                serde_json::to_string(&res).map_err(|e| e.to_string())?
            );
        }
        ["close-browser-pane", server, root, runtime_dir, name, pane, pid] => {
            let ctx = browser::BrowserCtx {
                server,
                root: Path::new(root),
                runtime_dir: Path::new(runtime_dir),
            };
            let target = browser::BrowserTarget {
                name,
                pane,
                pid: pid.parse::<u32>().map_err(|e| e.to_string())?,
            };
            browser::close_browser_pane(&ctx, &target)?;
        }
        ["terminate-browser", server, root, runtime_dir, name, pane, pid] => {
            let ctx = browser::BrowserCtx {
                server,
                root: Path::new(root),
                runtime_dir: Path::new(runtime_dir),
            };
            let target = browser::BrowserTarget {
                name,
                pane,
                pid: pid.parse::<u32>().map_err(|e| e.to_string())?,
            };
            browser::terminate_browser(&ctx, &target)?;
        }
        ["close-browsers", server, root, runtime_dir] => {
            let ctx = browser::BrowserCtx {
                server,
                root: Path::new(root),
                runtime_dir: Path::new(runtime_dir),
            };
            browser::close_browsers(&ctx)?;
        }
        _ => return Ok(false),
    }
    Ok(true)
}

fn run_orchestrate(refs: &[&str]) -> Result<bool, String> {
    match refs {
        ["start-pane"] => {
            let req: orchestrate::StartPaneRequest = read_stdin_json()?;
            let res = orchestrate::start_pane(&req)?;
            print!(
                "{}",
                serde_json::to_string(&res).map_err(|e| e.to_string())?
            );
        }
        ["stop-pane", server, root, id, name] => {
            orchestrate::stop_pane(server, Path::new(root), id, name)?;
        }
        ["close-frame-panes", server, root, id] => {
            orchestrate::close_frame_panes(server, Path::new(root), id)?;
        }
        ["open-frame", payload] => {
            let req: orchestrate::OpenFrameRequest =
                serde_json::from_str(payload).map_err(|e| e.to_string())?;
            orchestrate::open_frame(&req)?;
        }
        ["open-selector", payload] => {
            let req: orchestrate::OpenSelectorRequest =
                serde_json::from_str(payload).map_err(|e| e.to_string())?;
            orchestrate::open_selector(&req)?;
        }
        _ => return Ok(false),
    }
    Ok(true)
}

fn run() -> Result<(), String> {
    let args: Vec<String> = env::args().skip(1).collect();
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    if run_tmux(&refs)?
        || run_ipc(&refs)?
        || run_subagent(&refs)?
        || run_terminal(&refs)?
        || run_orchestrate(&refs)?
        || run_browser(&refs)?
    {
        return Ok(());
    }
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
        ["history"] => history::run_history(None)?,
        ["history", database] => history::run_history(Some(Path::new(database)))?,
        ["close-view", pane] => close::close_view(pane)?,
        ["confirm", title] => {
            if !confirm::confirm(title)? {
                return Err(String::new());
            }
        }
        ["pick-frame"] => select::pick_frame()?,
        ["git-view"] => git_view::run_git_view()?,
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
