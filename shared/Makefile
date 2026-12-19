SHELL := /bin/bash
.SHELLFLAGS := -eu -o pipefail -c
.DEFAULT_GOAL := select-target
ROOT := $(abspath $(dir $(lastword $(MAKEFILE_LIST)))/..)
ifneq ($(origin prompt),undefined)
export PROMPT := $(value prompt)
endif
unexport prompt
override PROMPT := $(value PROMPT)
override PROMPT_FILE := $(value PROMPT_FILE)
export PROMPT PROMPT_FILE
export id
override export BROWSER := $(value BROWSER)
override export BROWSER_ENDPOINT := $(value BROWSER_ENDPOINT)
override export TAB := $(value TAB)
override INPUT := $(value INPUT)
override OUTPUT := $(value OUTPUT)
export INPUT OUTPUT

.PHONY: select-target
select-target:
	@echo 'Supply a shared target' >&2; exit 1

.PHONY: pane-start pane-list pane-stop
export PANE TARGET PANE_SOURCE PANE_LOG
pane-start pane-stop: override PANE := $(value PANE)
pane-start: override TARGET := $(value TARGET)
pane-start: override PANE_SOURCE := $(value PANE_SOURCE)
pane-start: override PANE_LOG := $(value PANE_LOG)
pane-start pane-list pane-stop: override MAKEOVERRIDES :=
pane-start pane-list pane-stop:
	@$(MAKE) --no-print-directory -s -C "$(ROOT)" build
	@"$(ROOT)/target/release/panes" $@

ifneq ($(filter search history show-image,$(MAKECMDGOALS)),)
MAKEFLAGS += --no-print-directory
endif
.PHONY: search history show-image
show-image: override MODEL := $(value MODEL)
search show-image: override MAKEOVERRIDES :=
search show-image:
	@$(MAKE) --no-print-directory -s -C "$(ROOT)" build >&2
	@node --disable-warning=ExperimentalWarning "$(ROOT)/dist/src/cli.js" $@
history: override MAKEOVERRIDES :=
history:
	@$(MAKE) --no-print-directory -s -C "$(ROOT)" build >&2
	@"$(ROOT)/target/release/panes" history

override FILE := $(value FILE)
export FILE
.PHONY: edit
edit: override MAKEOVERRIDES :=
edit:
	@test -n "$$FILE" || { echo 'Supply FILE=<path> to open an edit pane' >&2; exit 1; }
	@unset FILE; $(MAKE) --no-print-directory -s -C "$(ROOT)" build
	@"$(ROOT)/target/release/panes" edit

.PHONY: subagent-start subagent-send subagent-stop
export MODEL KEY ROLE OUTCOME VERIFY CRITERIA CRITERIA_FILE SCOPE
subagent-start subagent-send subagent-stop: override PANE := $(value PANE)
subagent-start: override MODEL := $(value MODEL)
subagent-start: override ROLE := $(value ROLE)
subagent-start: override OUTCOME := $(value OUTCOME)
subagent-start: override VERIFY := $(value VERIFY)
subagent-start: override CRITERIA := $(value CRITERIA)
subagent-start: override CRITERIA_FILE := $(value CRITERIA_FILE)
subagent-start: override SCOPE := $(value SCOPE)
subagent-send: override KEY := $(value KEY)
subagent-start subagent-send subagent-stop: override MAKEOVERRIDES :=
subagent-start subagent-send subagent-stop:
	@$(MAKE) --no-print-directory -s -C "$(ROOT)" build
	@"$(ROOT)/target/release/panes" $@

.PHONY: preview preview-test test
preview: override export PREVIEW_KIND := $(value PREVIEW_KIND)
preview: override export PREVIEW_VALUE := $(value PREVIEW_VALUE)
preview: override MAKEOVERRIDES :=
preview:
	@python3 -B "$(ROOT)/shared/preview.py"

preview-test:
	@python3 -B "$(ROOT)/shared/test_preview.py"

test: preview-test openmw-test

.PHONY: git btop keys wiki-pane wiki-publish
git btop keys:
	@$(MAKE) --no-print-directory -f "$(ROOT)/shared/Makefile" pane-start PANE=$@ TARGET=$@-view PANE_SOURCE=shared PANE_LOG=0
wiki-pane:
	@$(MAKE) --no-print-directory -f "$(ROOT)/shared/Makefile" pane-start PANE=wiki TARGET=wiki-pane-view PANE_SOURCE=shared PANE_LOG=0

override export GRAPH_ROOT := $(value GRAPH_ROOT)
override export CHANGE := $(value CHANGE)
wiki-publish:
	@$(MAKE) --no-print-directory -f "$(ROOT)/shared/graphwiki/Makefile" $@

.PHONY: browser-connect browser-disconnect browser-status browser-tabs browser-run
browser-connect browser-disconnect browser-status browser-tabs browser-run:
	@$(MAKE) --no-print-directory -f "$(ROOT)/shared/browser/Makefile" $(@:browser-%=%)

OPENMW_TARGETS := openmw-connect openmw-play openmw-status openmw-run openmw-capture openmw-disconnect openmw-close
.PHONY: $(OPENMW_TARGETS) openmw-test
openmw-connect openmw-play: override export OPENMW_TOOLKIT := $(value STORYBOARD_TOOLKIT)
$(OPENMW_TARGETS): override export WORLD := $(value WORLD)
$(OPENMW_TARGETS): override export SCENE := $(value SCENE)
openmw-run: override export CONTEXT := $(value CONTEXT)
$(OPENMW_TARGETS): override MAKEOVERRIDES :=
$(OPENMW_TARGETS):
	@$(MAKE) --no-print-directory -s -C "$(ROOT)" build >&2
	@node --disable-warning=ExperimentalWarning "$(ROOT)/dist/src/openmw.js" $(@:openmw-%=%)

openmw-test:
	@$(MAKE) --no-print-directory -s -C "$(ROOT)" build
	@node --test "$(ROOT)/dist/test/openmw.test.js"

.PHONY: ocr slides-generate
ocr slides-generate: override MAKEOVERRIDES :=
ocr:
	@$(MAKE) --no-print-directory -s -f "$(ROOT)/shared/ocr/Makefile" run
slides-generate:
	@$(MAKE) --no-print-directory -s -f "$(ROOT)/shared/slides/Makefile" generate

.PHONY: listen
listen:
	@$(MAKE) --no-print-directory -s -C "$(ROOT)/shared/transcribe" build
	@$(MAKE) --no-print-directory -s -f "$(ROOT)/shared/Makefile" pane-start PANE=listen TARGET=listen-record PANE_SOURCE=shared
