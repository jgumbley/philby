SHELL := /bin/bash
.SHELLFLAGS := -eu -o pipefail -c
.DEFAULT_GOAL := view
MODULE := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
ROOT := $(abspath $(MODULE)/../..)
override MAKEOVERRIDES :=
.PHONY: view lint test
$(ROOT)/node_modules/: $(ROOT)/package.json
	@$(MAKE) --no-print-directory -s -C "$(ROOT)" node_modules/ >&2
view: $(ROOT)/node_modules/
	@node "$(MODULE)/keys.mjs"
lint: $(ROOT)/node_modules/
	@node --check "$(MODULE)/keys.mjs"
	@node --check "$(MODULE)/test/keys.test.mjs"
test: $(ROOT)/node_modules/
	@node --test "$(MODULE)"/test/*.test.mjs
