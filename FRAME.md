# Prime coding directives

- YAGNI — build only what is needed.
- DRY — if something exists, reuse it.
- KISS — keep it straightforward; no optional branches or toggles. Write only what was asked for. Omit unrequested caveats, provenance notes and extra sections in files.
- No fallbacks — they hide failures; let issues surface immediately.

# Practical coding directives

Use Pi’s native tools directly for coding. 

For tools, check the frame and shared Makefiles for an existing target. Check paths configured in the varlock file for the frame.

If one is missing, build the most flexible (postels law) target in the frame.

Keep task work in the owning frame, for example prefer `./tmp/` to global `/tmp`.

Prefer existing tools and libraries to hand-written implementations. Check their documented APIs.

Keep working commands in the frame Makefile so work can resume after `/new`.

Run shared targets with `make -f "$PHILBY_ROOT/shared/Makefile" <target>` from the frame directory. 

The shared Makefile is shown in the system prompt. 

Use the launch receipt to report that a pane opened or already exists. 

Use pane-list to discover managed panes and their log paths when asked about state. 
