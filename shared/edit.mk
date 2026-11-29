override FILE := $(value FILE)
export FILE
.PHONY: edit edit-force
edit: override MAKEOVERRIDES :=
edit:
	@unset FILE; $(MAKE) --no-print-directory -s -C "$(ROOT)" build
	@node --disable-warning=ExperimentalWarning "$(ROOT)/dist/src/edit.js"

export EDIT_PATH
edit-file-%: EDIT_PATH = $*
edit-file-%: edit-force
	@node --disable-warning=ExperimentalWarning "$(ROOT)/dist/src/edit.js" nvim
