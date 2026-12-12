# Philby

Philby is a working environment where you build tools as you work. You describe what you want in plain language. Pi uses the tools you already have and can write small programs to fill the gaps. You decide what to build and what to keep.

Philby runs Pi in tmux and organises work into **frames**. Each frame is a persistent workspace with its own purpose, files, tools and conversation.

For example, in a photography frame you might ask Pi to make a contact sheet from a folder of photos. Once you like the layout, Pi can save the steps as a script and give it a name in the frame’s Makefile. When the next batch arrives, you can run the command yourself or ask Pi to use it.

Close a frame and reopen it to pick up where you left off. Use `/new` to start a fresh conversation in the same workspace. You can still run the tools you’ve built, consult your files and wiki, and search the conversation history for earlier decisions.

## First run

On macOS or Linux you need Node.js 22.19 or later, npm, GNU Make, Bash, and tmux.

Each frame can use a model from one of Pi’s built-in providers or a custom provider, including a locally hosted model. [Local provider example](models.json.example)

1. From the checkout, run `make login` to connect your provider. This checkout keeps its Pi configuration in `.pi/agent/`.
2. Set `DEFAULT_MODEL` in the checkout’s `.env` to a model available from that provider. The [example environment file](.env.example) shows the format.
3. Run `make` to open the frame chooser. Create a frame or select a saved one. A saved frame uses its own model.

## Working in a frame

A plain frame starts with Pi’s native coding tools, the prime directives, and the Make working convention from `FRAME.md`. Its own `SCOPE.md` supplies its purpose. The repository’s `AGENTS.md` guides development of Philby itself. [Frame convention](FRAME.md) · [Development guidance](AGENTS.md)

Each frame keeps its harness settings (`model`, optional `thinkingLevel`, and `toolSources`) in `.state/settings.json`. Edit the file while the frame is closed, then reopen it. Tool environment variables belong in the frame’s `.env` and `.env.schema`.

Shared tools let you search the web, automate browser tabs, read Google Workspace files and chats, transcribe speech, extract text from scans, and create slides. In panes you can edit files, browse the frame wiki, review Git changes, and monitor system resources.

Frames build their own tools in their Makefile and receive the shared Makefile in the system prompt on open and on `/new`. The Makefiles and the scripts they delegate to define each tool’s interface. [Shared Makefile](shared/Makefile) · [Workspace controls](tmux/README.md)

[AGPL-3.0-only](LICENSE)
