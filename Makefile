SHELL := /bin/bash
.SHELLFLAGS := -eu -o pipefail -c
.DEFAULT_GOAL := start
include shared/platform.mk
include shared/clipboard.mk
export id PHILBY_DETACHED
.PHONY: start window build config-lint lint units test acceptance digest ingest quit stop clean rust-lint rust-test rust-build
define success
	@exec >&2; \
	printf '\033[32m\n'; \
	set -- 🕵️ 🔒 📡 🗝️ 🥃; \
	icon_idx=$$(( $$(od -An -N2 -tu2 /dev/urandom | tr -d ' ') % $$# + 1 )); \
	while [ $$icon_idx -gt 1 ]; do shift; icon_idx=$$((icon_idx - 1)); done; \
	printf '%s > \033[33m%s\033[0m accomplished\n' "$$1" '$@'; \
	printf '\033[90m{{{ %s | user=%s | host=%s | procid=%s | parentproc=%s }}}\033[0m\n\033[0m' "$$(date +%Y-%m-%d_%H:%M:%S)" "$$(whoami)" "$$(hostname)" "$$$$" "$$PPID"
endef
node_modules/: package.json
	npm install --no-package-lock
	@touch node_modules

dist/.built: $(wildcard src/*.ts test/*.ts tmux/*.ts tmux/test/*.ts) tsconfig.json package.json node_modules/
	rm -rf dist/src dist/test dist/tmux
	npm run build
	@touch dist/.built

rust-lint:
	@cargo fmt --all -- --check
	@cargo clippy --workspace --locked --all-targets -- -D warnings -D clippy::cognitive-complexity \
	  -D clippy::too-many-arguments -D clippy::too-many-lines \
	  -D clippy::nonminimal-bool -D clippy::needless_continue \
	  -D clippy::large-enum-variant -D clippy::result_large_err \
	  -D clippy::type-complexity -D clippy::excessive-nesting

rust-test: rust-lint
	@cargo test --workspace --locked

rust-build: rust-test
	@cargo build --workspace --locked --release --quiet

target/release/graphwiki: shared/graphwiki/Cargo.toml $(wildcard shared/graphwiki/src/*.rs shared/graphwiki/src/*/*.rs)
target/release/panes: tmux/Cargo.toml $(wildcard tmux/src/*.rs)
target/release/graphwiki target/release/panes: Cargo.toml Cargo.lock
	@$(MAKE) --no-print-directory rust-build >&2

build: dist/.built target/release/graphwiki target/release/panes
config-lint: build
	@node --disable-warning=ExperimentalWarning dist/src/cli.js config-lint
.PHONY: provider-models login frame-config-lint
provider-models: build
	@node --disable-warning=ExperimentalWarning shared/$@.mjs
login: build
	@node --disable-warning=ExperimentalWarning dist/src/cli.js $@
frame-config-lint: build
	@node --disable-warning=ExperimentalWarning dist/src/cli.js $@
start: build
	@node --disable-warning=ExperimentalWarning dist/src/cli.js open
	$(success)
window quit stop: build
	@node --disable-warning=ExperimentalWarning dist/src/cli.js $@
	$(success)
lint: node_modules/
	@npm run lint
	@$(MAKE) --no-print-directory -C shared/browser lint
	@$(MAKE) --no-print-directory -C shared/ocr lint
	@$(MAKE) --no-print-directory -C shared/slides lint
	@$(MAKE) --no-print-directory -C shared/google-workspace lint
	@$(MAKE) --no-print-directory -C shared/keys lint
	@$(MAKE) --no-print-directory rust-lint
	$(success)
UNIT_TESTS := $(addsuffix .test.ts,$(addprefix test/,frame-config models settings store tui varlock))
units: build
	@node --test $(UNIT_TESTS:%.ts=dist/%.js)
	@$(MAKE) --no-print-directory -C tmux units
	$(success)
.PHONY: subagent-notify-test
subagent-notify-test:
	@node --test test/subagent-notify.test.mjs
test: units lint subagent-notify-test
	@$(MAKE) --no-print-directory -f shared/Makefile preview-test
	@node --test $(patsubst %.ts,dist/%.js,$(filter-out $(UNIT_TESTS),$(wildcard test/*.test.ts)))
	@$(MAKE) --no-print-directory -C tmux acceptance
	@$(MAKE) --no-print-directory -C shared/ocr test
	@$(MAKE) --no-print-directory -C shared/slides test
	@$(MAKE) --no-print-directory -C shared/google-workspace test
	@$(MAKE) --no-print-directory -C shared/keys test
	@cargo test --workspace --locked
	$(success)
acceptance:
	@$(MAKE) --no-print-directory -C shared/browser acceptance
	$(success)
digest:
	@set -eu -o pipefail; git ls-files -z --deduplicate | LC_ALL=C sort -z | while IFS= read -r -d '' file; do [ -e "$$file" ] || continue; printf '\n--- %s ---\n' "$$file"; cat -- "$$file"; done
	$(success)
ingest:
	$(copy_digest)
	$(success)
clean:
	rm -rf target node_modules dist shared/browser/dist package-lock.json
	$(success)
