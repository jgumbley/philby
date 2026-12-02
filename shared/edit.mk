.PHONY: edit-force
export EDIT_PATH
edit-file-%: EDIT_PATH = $*
edit-file-%: edit-force
	@node --disable-warning=ExperimentalWarning "$(ROOT)/dist/src/edit.js" nvim
