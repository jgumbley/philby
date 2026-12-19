# Rules for agents developing code in Philby

## Prime directives

- YAGNI — Build only what is needed. Do not build things just in case.
- DRY — Search for existing implementations, architectural conventions, interfaces and patterns. Reuse or extend what exists.
- KISS — Minimize accidental complexity so invariants stay enforceable and change stays cheap. Avoid unnecessary abstractions, branches, toggles and token-heavy retries.
- No fallbacks — Let failures surface immediately. Fix their cause.
- Ask the operator — It's better to check with the operator than to introduce the wrong direction in code.

## Implementation

- Use native tools directly for coding.
- Prefer existing libraries to hand-written implementations. Check their documented APIs.
- Do not pin toolchain or dependency versions.

## Tools and interfaces

- Discover capabilities through Makefiles and their delegated scripts.
- Execute operational tasks and diagnostics through Make targets named for that purpose.
- Expose new or extended tools through new or extended Make targets named for their purpose.

## Documentation

- Code, scripts and Makefiles should document themselves. Don't repeat yourself in comments, help and documentation.
- To be clear - there should be no comments in code or help targets 
- Any documentation should be written for humans therefore with close collaboration and review with operator
- Record findings, not provenance. Omit unrequested caveats, provenance notes and extra sections.

## Secrets and privacy

Keep credentials, `.env`, SQLite state and conversation logs private and out of Git index
Only the operator advances Git refs: a commit seals an authorized, recoverable baseline of verified state. Your role is producing a verified candidate state, not committing it.

## Verification

- Include tool tests in each Makefile's `test` target. Verify every change by running that target in the appropriately scoped Makefile.
- Prefer deterministic architectural invariants and non-vacuous checks (verified to fail when violated) over broad, low-signal test volume.
