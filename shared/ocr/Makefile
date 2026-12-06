SHELL := /bin/bash
.SHELLFLAGS := -eu -o pipefail -c
.DEFAULT_GOAL := help
MODULE := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
ROOT := $(abspath $(MODULE)/../..)
override INPUT := $(value INPUT)
override OUTPUT := $(value OUTPUT)
export INPUT OUTPUT
override MAKEOVERRIDES :=
.PHONY: help run diagnose lint test
help:
	@echo 'run INPUT=local.pdf|png|jpg|jpeg [OUTPUT=new.txt] — extract English text with Scribe.js'
	@echo 'Prints text with form-feed page separators; OUTPUT saves it without overwriting an existing file'
	@echo 'diagnose — check Node, native rendering and bundled English language data'
	@echo 'lint test — validate the shared OCR tool with temporary documents'
$(ROOT)/node_modules/: $(ROOT)/package.json
	@$(MAKE) --no-print-directory -s -C "$(ROOT)" node_modules/ >&2
run diagnose: $(ROOT)/node_modules/
	@node "$(MODULE)/ocr.mjs" $@
lint: $(ROOT)/node_modules/
	@node --check "$(MODULE)/ocr.mjs"
test: $(ROOT)/node_modules/
	@node --test "$(MODULE)"/test/*.test.mjs
