SHELL := /bin/bash
.SHELLFLAGS := -eu -o pipefail -c
.DEFAULT_GOAL := run
include shared/graphwiki/clipboard.mk
export id PHILBY_DETACHED
.PHONY: run window deps deps-update build config-lint lint test help digest ingest quit cleanup
define success
	@exec >&2; \
	printf '\033[32m\n'; \
	set -- 🕵️ 🔒 📡 🗝️ 🥃; \
	icon_idx=$$(( $$(od -An -N2 -tu2 /dev/urandom | tr -d ' ') % $$# + 1 )); \
	while [ $$icon_idx -gt 1 ]; do shift; icon_idx=$$((icon_idx - 1)); done; \
	printf '%s > \033[33m%s\033[0m accomplished\n' "$$1" '$@'; \
	printf '\033[90m{{{ %s | user=%s | host=%s | procid=%s | parentproc=%s }}}\033[0m\n\033[0m' "$$(date +%Y-%m-%d_%H:%M:%S)" "$$(whoami)" "$$(hostname)" "$$$$" "$$PPID"
endef
node_modules/.package-lock.json: package.json package-lock.json
	npm ci


deps: node_modules/.package-lock.json

deps-update:
	npm update --package-lock-only
	npm install --package-lock-only
	$(MAKE) -B deps

dist/.built: $(wildcard src/*.ts test/*.ts tmux/*.ts tmux/test/*.ts) tsconfig.json package.json package-lock.json node_modules/.package-lock.json
	rm -rf dist/src dist/test dist/tmux
	npm run build
	@touch dist/.built

build: dist/.built
config-lint: build
	@node --disable-warning=ExperimentalWarning dist/src/cli.js config-lint
run: build
	@node --disable-warning=ExperimentalWarning dist/src/cli.js open
window quit cleanup: build
	@node --disable-warning=ExperimentalWarning dist/src/cli.js $@
lint: deps
	@npm run lint
	@$(MAKE) --no-print-directory -C shared/browser lint
	@$(MAKE) --no-print-directory -C shared/ocr lint
	@$(MAKE) --no-print-directory -C shared/slides lint
	@$(MAKE) --no-print-directory -C shared/google-workspace lint
	@$(MAKE) --no-print-directory -C shared/graphwiki lint
	$(success)
test: lint build
	@npm test
	@$(MAKE) --no-print-directory -C tmux test
	@$(MAKE) --no-print-directory -C shared/browser test
	@$(MAKE) --no-print-directory -C shared/ocr test
	@$(MAKE) --no-print-directory -C shared/slides test
	@$(MAKE) --no-print-directory -C shared/google-workspace test
	@$(MAKE) --no-print-directory -C shared/graphwiki test
	$(success)
help:
	@echo 'deps-update — refresh the npm lockfile for package.json, then install the locked dependencies'
	@echo 'Navigation: Ctrl-End / Ctrl-Home; macOS Kitty: Cmd-Option-Right / Cmd-Option-Left (requires allow_remote_control yes)'
	@echo 'digest — print existing Git-tracked files; ingest — copy that digest to the macOS or Linux clipboard'
	@echo 'quit — close all Philby frames after y/n confirmation; /quit works inside any agent frame'
digest:
	@set -eu -o pipefail; git ls-files -z --deduplicate | LC_ALL=C sort -z | while IFS= read -r -d '' file; do [ -e "$$file" ] || continue; printf '\n--- %s ---\n' "$$file"; cat -- "$$file"; done
	$(success)
ingest:
	$(copy_digest)
	$(success)
