use std::{
    env, fs,
    io::{self, IsTerminal, Read},
    path::{Path, PathBuf},
    process::ExitCode,
};

const USAGE: &str = "Usage: graphwiki <operation> [<graph-root> <argument>]

Operations:
  context <graph-root> <query>   Search pages and linked source pages
  publish <graph-root> <change> Publish .drafts/<change>/pages
  journal <graph-root> <entry>  Append immediately to the UTC daily journal
  index   <graph-root> ''       Regenerate pages/index.md
  lint    <graph-root> ''       Check pages and report unresolved links
  browse  <graph-root> ''       Read articles and journals in the terminal

When called with only <operation>, reads GRAPH_ROOT and PROMPT_FILE/PROMPT/CHANGE/stdin.
Run graphwiki without arguments or with --help to show this help.
";

fn nonempty_env(name: &str) -> Option<String> {
    env::var(name).ok().filter(|value| !value.is_empty())
}

fn read_stdin() -> graphwiki::Result<String> {
    if io::stdin().is_terminal() {
        return Err("Supply PROMPT_FILE, prompt, or stdin".into());
    }
    let mut input = String::new();
    io::stdin()
        .read_to_string(&mut input)
        .map_err(|error| error.to_string())?;
    Ok(input)
}

fn read_prompt() -> graphwiki::Result<String> {
    if let Some(path) = nonempty_env("PROMPT_FILE") {
        return fs::read_to_string(path).map_err(|error| error.to_string());
    }
    nonempty_env("PROMPT").map_or_else(read_stdin, Ok)
}

fn require_nonempty(value: String, message: &str) -> graphwiki::Result<String> {
    if value.trim().is_empty() {
        return Err(message.into());
    }
    Ok(value)
}

fn prompt_error(operation: &str) -> graphwiki::Result<&'static str> {
    match operation {
        "context" => Ok("Nonempty search prompt required"),
        "journal" => Ok("Nonempty journal entry required"),
        _ => Err("Unknown wiki operation".into()),
    }
}

fn env_argument(operation: &str) -> graphwiki::Result<String> {
    if matches!(operation, "index" | "lint" | "browse") {
        return Ok(String::new());
    }
    if operation == "publish" {
        return require_nonempty(env::var("CHANGE").unwrap_or_default(), "CHANGE is required");
    }
    require_nonempty(read_prompt()?, prompt_error(operation)?)
}

fn resolve_env_args(operation: &str) -> graphwiki::Result<(String, PathBuf, String)> {
    let root = nonempty_env("GRAPH_ROOT").ok_or("GRAPH_ROOT is required")?;
    let argument = env_argument(operation)?;
    let canonical = fs::canonicalize(root).map_err(|error| error.to_string())?;
    Ok((operation.to_string(), canonical, argument))
}

fn resolve_args(args: &[String]) -> graphwiki::Result<(String, PathBuf, String)> {
    match args {
        [operation] => resolve_env_args(operation),
        [operation, root, argument] => {
            Ok((operation.clone(), PathBuf::from(root), argument.clone()))
        }
        _ => Err(USAGE.into()),
    }
}

fn execute() -> graphwiki::Result<()> {
    let args: Vec<String> = env::args().skip(1).collect();
    if help_requested(&args) {
        print!("{USAGE}");
        return Ok(());
    }
    if args == ["edit"] {
        return graphwiki::viewer::edit_from_env();
    }
    let (operation, root, argument) = resolve_args(&args)?;
    if operation == "browse" {
        return graphwiki::viewer::run(Path::new(&root));
    }
    print!(
        "{}",
        graphwiki::execute(&operation, Path::new(&root), &argument)?
    );
    Ok(())
}

fn help_requested(args: &[String]) -> bool {
    args.is_empty() || args == ["--help"] || args == ["-h"]
}

fn main() -> ExitCode {
    match execute() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("error: {error}");
            ExitCode::FAILURE
        }
    }
}
