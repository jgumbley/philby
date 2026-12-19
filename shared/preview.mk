.PHONY: preview preview-test
preview preview-test:
	@$(MAKE) --no-print-directory -f "$$PHILBY_ROOT/shared/Makefile" $@

test: preview-test
