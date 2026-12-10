include $(dir $(lastword $(MAKEFILE_LIST)))../Makefile

.PHONY: transcribe-record wiki-pane-view lg-view btop-view
ifeq ($(MAKECMDGOALS),transcribe-record)
include $(ROOT)/platform.mk
endif
transcribe-record:
ifeq ($(PHILBY_PLATFORM),Linux)
	@exec "$(ROOT)/dist/vosk/bin/python" "$(ROOT)/shared/transcribe/record.py"
else
	@exec "$(ROOT)/dist/transcribe"
endif
wiki-pane-view:
	@$(MAKE) --no-print-directory -f "$(ROOT)/shared/graphwiki/Makefile" $@
lg-view:
	@test -e .git || { echo 'This frame has no Git repository' >&2; exit 1; }
	@exec lazygit
btop-view:
	@exec btop

.PHONY: edit-force
export EDIT_PATH
edit-file-%: EDIT_PATH = $*
edit-file-%: edit-force
	@"$(ROOT)/target/release/panes" edit nvim

subagent-%: edit-force
	@exec "$(ROOT)/target/release/panes" subagent-run "$*"
