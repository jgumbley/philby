SHELL := /bin/bash
.SHELLFLAGS := -eu -o pipefail -c
.DEFAULT_GOAL := help
ROOT := $(abspath $(dir $(lastword $(MAKEFILE_LIST)))/..)
.PHONY: help deps build units acceptance test
help:
	@echo 'deps / build — use the shared Philby TypeScript project'
	@echo 'test — validate tmux frames, selection, terminal input, persistence and shutdown'
deps build:
	@$(MAKE) --no-print-directory -C "$(ROOT)" $@
UNIT_TESTS := test/kitty.test.ts test/pane-recipes.test.ts
units: build
	@node --test $(UNIT_TESTS:%.ts=$(ROOT)/dist/tmux/%.js)
acceptance: build
	@cd "$(ROOT)" && node --test $(patsubst %.ts,dist/tmux/%.js,$(filter-out $(UNIT_TESTS),$(wildcard test/*.test.ts)))
test: units acceptance
