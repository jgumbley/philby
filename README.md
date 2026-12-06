# Philby

Philby runs persistent Pi agents in tmux. Close a frame and reopen it to continue where you left off.

Its intended as a general-purpose working environment. Work is organised into frames, each with a resettable conversation, the ability to search its own memory (durable logs, wiki and own working filesystem), scope, instructions and tools.

Frames are encouraged to build small reusable tools for their responsibilities and expose them through Make. You decide what the frames are for and steer their work. Nothing is expected to be autonomous.

## First run

On macOS or Linux you need Node.js 22.19 or later, npm, GNU Make, Bash, and tmux.

Each frame can use a model from one of Pi’s built-in providers or a custom provider, including a locally hosted model. [Local provider example](models.json.example)

1. From the checkout, run `make login` to connect your provider. This checkout keeps its Pi configuration in `.pi/agent/`.
2. Set `DEFAULT_MODEL` in the checkout’s `.env` to a model available from that provider. The [example environment file](.env.example) shows the format.
3. Run `make` to open the frame chooser. Create a frame or select a saved one. A saved frame uses its own model.

## Working in a frame

A plain frame starts with Pi’s native coding tools, the prime directives, and the Make working convention from `FRAME.md`. Its own `SCOPE.md` supplies its purpose. The repository’s `AGENTS.md` guides development of Philby itself. [Frame convention](FRAME.md) · [Development guidance](AGENTS.md)

Each frame keeps its harness settings (`model`, optional `thinkingLevel`, `memory`, and `toolSources`) in `.state/settings.json`. Edit the file while the frame is closed, then reopen it. Tool environment variables belong in the frame’s `.env` and `.env.schema`.

Shared tools let you search the web, automate browser tabs, read Google Workspace files and chats, transcribe speech, extract text from scans, and create slides. In panes you can edit files, browse the frame wiki, review Git changes, and monitor system resources.

Frames build their own tools in their Makefile and receive the shared Makefile in the system prompt on open and on `/new`. The Makefiles and the scripts they delegate to define each tool’s interface. [Shared Makefile](shared/Makefile) · [Workspace controls](tmux/README.md)

[AGPL-3.0-only](LICENSE)
