GRAPHWIKI_AUTHORING := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
override GRAPH_ROOT := $(CURDIR)/wiki
export GRAPH_ROOT
.PHONY: context publish index lint editorial-lint journal
context index journal:
	@$(MAKE) --no-print-directory -f "$(GRAPHWIKI_AUTHORING)/../Makefile" wiki-$@ GRAPH_ROOT="$$GRAPH_ROOT"
publish:
	@$(MAKE) --no-print-directory editorial-lint
	@$(MAKE) --no-print-directory -f "$(GRAPHWIKI_AUTHORING)/../Makefile" wiki-publish GRAPH_ROOT="$$GRAPH_ROOT"

export CHANGE
editorial-lint:
	@node "$(GRAPHWIKI_AUTHORING)/editorial.mjs"
lint:
	@$(MAKE) --no-print-directory -f "$(GRAPHWIKI_AUTHORING)/../Makefile" wiki-lint GRAPH_ROOT="$$GRAPH_ROOT"
	@$(MAKE) --no-print-directory editorial-lint CHANGE=
