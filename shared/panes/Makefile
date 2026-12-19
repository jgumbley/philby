include $(dir $(lastword $(MAKEFILE_LIST)))../Makefile

.PHONY: listen-record wiki-pane-view git-view btop-view keys-view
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
	@exec "$(ROOT)/target/release/panes" git-view
btop-view:
	@exec btop
keys-view:
	@$(MAKE) --no-print-directory -s -f "$(ROOT)/shared/keys/Makefile" view

.PHONY: edit-force
export EDIT_PATH
edit-file-%: EDIT_PATH = $*
edit-file-%: edit-force
	@"$(ROOT)/target/release/panes" edit nvim

wiki-edit-%: EDIT_PATH = $*
wiki-edit-%: edit-force
	@$(MAKE) --no-print-directory -s -f "$(ROOT)/shared/graphwiki/Makefile" wiki-edit

wiki-action-%: export WIKI_ACTION = $*
wiki-action-%: edit-force
	@page="$${WIKI_ACTION%%..*}"; target="$${WIKI_ACTION#*..}"; \
	[[ "$$WIKI_ACTION" == *..* && "$$page" =~ ^[a-zA-Z0-9_.-]+$$ && "$$target" =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$$ ]] || exit 1; \
	exec $(MAKE) --no-print-directory -r -f Makefile -- "$$target" "PAGE=$$page"

subagent-%: edit-force
	@exec "$(ROOT)/target/release/panes" subagent-run "$*"
