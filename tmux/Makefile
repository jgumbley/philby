SHELL := /bin/bash
.SHELLFLAGS := -eu -o pipefail -c
.DEFAULT_GOAL := help
ROOT := $(abspath $(dir $(lastword $(MAKEFILE_LIST)))/..)
.PHONY: help deps build test
help:
	@echo 'deps / build — use the shared Philby TypeScript project'
	@echo 'test — validate tmux frames, selection, terminal input, persistence and shutdown'
deps build:
	@$(MAKE) --no-print-directory -C "$(ROOT)" $@
.PHONY: reload-controls
reload-controls: build
	@node --disable-warning=ExperimentalWarning "$(ROOT)/dist/src/cli.js" reload-controls
test: build
	@cd "$(ROOT)" && node --test dist/tmux/test/*.test.js
