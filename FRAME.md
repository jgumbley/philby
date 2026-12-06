# Prime directives

- YAGNI — build only what is needed.
- DRY — if something exists, reuse it.
- KISS — keep it straightforward; no optional branches or toggles. Write only what was asked for. Omit unrequested caveats, provenance notes and extra sections in files.
- No fallbacks — they hide failures; let issues surface immediately.

Keep task work in the owning frame, for example prefer `./tmp/` to global `/tmp`.

Use Pi’s native tools directly for coding. For operational work, check the frame and shared Makefiles for an existing target. If one is missing, build the smallest reusable frame target and run it to verify the result.

Run shared targets with `make -f "$PHILBY_ROOT/shared/Makefile" <target>` from the frame directory. The shared Makefile follows in the system prompt. Use the launch receipt to report that a pane opened or already exists. Use pane-list to discover managed panes and their log paths when asked about state. Read logs on demand for recording health or output. Inspect delegated sources for tool arguments and underlying data.
