include $(dir $(lastword $(MAKEFILE_LIST)))../Makefile

.PHONY: listen-record wiki-pane-view git-view btop-view
ifeq ($(MAKECMDGOALS),listen-record)
include $(ROOT)/shared/platform.mk
endif
listen-record:
ifeq ($(PHILBY_PLATFORM),Linux)
	@exec "$(ROOT)/dist/transcribe-py/bin/python" "$(ROOT)/shared/transcribe/record.py"
else
	@exec "$(ROOT)/dist/transcribe"
endif
wiki-pane-view:
	@$(MAKE) --no-print-directory -f "$(ROOT)/shared/graphwiki/Makefile" $@
git-view:
	@test -e .git || { echo 'This frame has no Git repository' >&2; exit 1; }
	@exec lazygit
btop-view:
	@exec btop

.PHONY: edit-force
export EDIT_PATH
edit-file-%: EDIT_PATH = $*
edit-file-%: edit-force
	@"$(ROOT)/target/release/panes" edit nvim

wiki-edit-%: EDIT_PATH = $*
wiki-edit-%: edit-force
	@$(MAKE) --no-print-directory -s -f "$(ROOT)/shared/graphwiki/Makefile" wiki-edit

subagent-%: edit-force
	@exec "$(ROOT)/target/release/panes" subagent-run "$*"
