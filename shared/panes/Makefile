include $(dir $(lastword $(MAKEFILE_LIST)))../Makefile

.PHONY: transcribe-record wiki-pane-view
transcribe-record:
	@exec "$(ROOT)/dist/transcribe"
wiki-pane-view:
	@$(MAKE) --no-print-directory -f "$(ROOT)/shared/graphwiki/Makefile" $@

.PHONY: edit-force
export EDIT_PATH
edit-file-%: EDIT_PATH = $*
edit-file-%: edit-force
	@node --disable-warning=ExperimentalWarning "$(ROOT)/dist/src/edit.js" nvim
