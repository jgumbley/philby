SHELL := /bin/bash
.SHELLFLAGS := -eu -o pipefail -c
.DEFAULT_GOAL := build

MODULE := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
ROOT := $(abspath $(MODULE)/../..)
CARGO ?= cargo
TARGET_DIR := $(or $(CARGO_TARGET_DIR),$(ROOT)/target)
BIN := $(TARGET_DIR)/release/graphwiki
RUST_SOURCES := $(wildcard $(MODULE)/src/*.rs $(MODULE)/src/*/*.rs) $(MODULE)/Cargo.toml $(ROOT)/Cargo.toml $(ROOT)/Cargo.lock
DIGEST_FILES := AGENTS.md DECISIONS.md Makefile Cargo.toml ../../.clippy.toml ../../rustfmt.toml common.mk ../clipboard.mk tests/fixtures/consumer.mk
DIGEST_DIRS := src tests
include $(dir $(lastword $(MAKEFILE_LIST)))common.mk

export OPERATION ARGUMENT GRAPH_ROOT
ifneq ($(origin prompt),undefined)
export PROMPT := $(value prompt)
endif
export PROMPT PROMPT_FILE
override export GRAPH_ROOT := $(value GRAPH_ROOT)
override export CHANGE := $(value CHANGE)

.PHONY: help wiki-context wiki-publish wiki-index wiki-lint wiki-journal run build compile invoke release test fmt fmt-lint clippy doc lint clean ci coverage complexity

help:
	@echo 'wiki-context GRAPH_ROOT=path — search with PROMPT_FILE, prompt, or stdin'
	@echo 'wiki-publish GRAPH_ROOT=path CHANGE=id; wiki-index; wiki-lint — graph operations'
	@echo 'wiki-browse GRAPH_ROOT=path — terminal browser with clickable links'
	@echo 'lint — formatting and Clippy; test — tests; ci — lint, test, and build'

.PHONY: wiki-browse wiki-edit wiki-pane-view update-lock
$(BIN): $(RUST_SOURCES)
	@$(CARGO) build --locked --release --quiet --manifest-path "$(MODULE)/Cargo.toml"

wiki-context wiki-publish wiki-index wiki-lint wiki-journal wiki-browse wiki-edit: $(BIN)
	@"$(BIN)" $(@:wiki-%=%)

wiki-pane-view: export PHILBY_WIKI_PREVIEW := 1
wiki-pane-view:
	@[[ -n "$${PHILBY_FRAME:-}" && "$$PWD" -ef "$${PHILBY_FRAMES_DIR:?}/$$PHILBY_FRAME" ]] || { echo 'The wiki pane must run in its owning frame' >&2; exit 1; }
	@if [[ ! -e wiki && ! -L wiki ]]; then mkdir -p wiki/pages; fi
	@$(MAKE) --no-print-directory -f "$(MODULE)/Makefile" wiki-browse GRAPH_ROOT=wiki

update-lock:
	$(CARGO) update --workspace

run: build
	$(CARGO) run --locked

compile: $(BIN)

invoke:
	@$(CARGO) run --locked --quiet -- "$$OPERATION" "$$GRAPH_ROOT" "$$ARGUMENT"

fmt:
	$(CARGO) fmt --all

fmt-lint:
	$(CARGO) fmt --all -- --check

clippy: fmt-lint
	$(CARGO) clippy --locked --all-targets -- -D warnings -D clippy::cognitive-complexity \
	  -D clippy::too-many-arguments -D clippy::too-many-lines \
	  -D clippy::nonminimal-bool -D clippy::needless_continue \
	  -D clippy::large-enum-variant -D clippy::result_large_err \
	  -D clippy::type-complexity -D clippy::excessive-nesting

lint: clippy

complexity:
	$(CARGO) test --locked --test complexity -- --nocapture

test:
	$(CARGO) test --locked

build: test
	$(CARGO) build --locked

release:
	$(CARGO) build --locked --release

ci: lint build

coverage:
	$(CARGO) llvm-cov --summary-only

doc:
	$(CARGO) doc --locked

clean:
	$(CARGO) clean
