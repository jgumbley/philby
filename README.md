# 🕵️ Philby

Philby is an environment for getting work done with LLMs. You describe what you want in plain language. If philby can't complete the work you can build a new tool so the capabilities compound.

Philby organises work into **frames**. A frame is a customizable workspace that develops around a particular activity. Frames are distinct from codebases: code and Makefiles are deterministic machinery built to enforce invariants and accomplish the activity, while Git commits remain operator-authorized baselines. As you work, the frame accumulates three kinds of knowledge.

- **Procedural** — how to do things, stored in Makefiles and scripts.
- **Declarative** — what is known, stored the frame's wiki and for supporting context files.
- **Historical** — what happened, stored in conversation logs.

Frames are durable, so you can Close a frame and reopen it to pick up where you left off. You can start a fresh LLM session with `/new` or switch language models without losing the workspace or the knowledge it holds.

## First run

On macOS or Linux you need Node.js 22.19 or later, npm, rustup, Git, GNU Make, Bash, and tmux.

Each frame can use a model from one of Pi’s built-in providers or a custom provider, including a locally hosted model. [Local provider example](models.json.example)

1. From the checkout, run `make login` to connect your provider. This checkout keeps its Pi configuration in `.pi/agent/`.
2. Set `DEFAULT_MODEL` in the checkout’s `.env` to a model available from that provider. The [environment schema](.env.schema) defines the format.
3. Run `make` to open the frame chooser. Create a frame or select a saved one. A saved frame uses its own model.

## Working in a frame

Every frame starts with Pi’s native coding tools. On open and on `/new`, Philby loads the shared development rules in [AGENTS.md](AGENTS.md), the frame conventions in [FRAME.md](FRAME.md) and the frame’s own `SCOPE.md`, in that order.

Each frame keeps its harness settings (`model`, optional `thinkingLevel`, and `toolSources`) in `.state/settings.json`. Edit the file while the frame is closed, then reopen it. Tool environment variables belong in the frame’s `.env` and `.env.schema`.

Shared tools let you search the web, automate browser tabs, read Google Workspace files and chats, transcribe speech, extract text from scans, and create slides. In panes you can edit files, browse the frame wiki, review Git changes, and monitor system resources.

Frames build their own tools in their Makefile and receive the shared Makefile in the system prompt on open and on `/new`. The Makefiles and the scripts they delegate to define each tool’s interface. [Shared Makefile](shared/Makefile) · [Workspace controls](tmux/README.md)

[AGPL-3.0-only](LICENSE)
