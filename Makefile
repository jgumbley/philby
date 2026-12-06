SHELL := /bin/bash
.SHELLFLAGS := -eu -o pipefail -c
.DEFAULT_GOAL := run
include platform.mk
include shared/graphwiki/clipboard.mk
export id PHILBY_DETACHED
.PHONY: run window deps deps-update build config-lint lint units test acceptance help digest ingest quit cleanup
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
.PHONY: provider-models login frame-config-lint
provider-models: build
	@node --disable-warning=ExperimentalWarning shared/$@.mjs
login: build
	@node --disable-warning=ExperimentalWarning dist/src/cli.js $@
frame-config-lint: build
	@node --disable-warning=ExperimentalWarning dist/src/cli.js $@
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
UNIT_TESTS := $(addsuffix .test.ts,$(addprefix test/,frame-config models settings store tui varlock))
units: build
	@node --test $(UNIT_TESTS:%.ts=dist/%.js)
	@$(MAKE) --no-print-directory -C tmux units
	$(success)
test: units lint
	@node --test $(patsubst %.ts,dist/%.js,$(filter-out $(UNIT_TESTS),$(wildcard test/*.test.ts)))
	@$(MAKE) --no-print-directory -C tmux acceptance
	@$(MAKE) --no-print-directory -C shared/ocr test
	@$(MAKE) --no-print-directory -C shared/slides test
	@$(MAKE) --no-print-directory -C shared/google-workspace test
	@$(MAKE) --no-print-directory -C shared/graphwiki test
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
