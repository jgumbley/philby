SHELL := /bin/bash
.SHELLFLAGS := -eu -o pipefail -c
include ../../platform.mk

ifeq ($(PHILBY_PLATFORM),Darwin)
BIN := ../../dist/transcribe
SWIFT_FLAGS := -module-cache-path ../../dist/swift-module-cache -parse-as-library -O -target arm64-apple-macosx26.0 -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker Info.plist

.PHONY: build platform
build: platform $(BIN)
platform:
	@test "$$(uname -m)" = "arm64" && test "$$(sw_vers -productVersion | cut -d. -f1)" -ge 26 || { echo 'Transcription requires Apple Silicon and macOS 26 or later.' >&2; exit 1; }
$(BIN): Recorder.swift Microphone.swift Transcript.swift Info.plist Makefile | platform
	@mkdir -p ../../dist
	@set -eu; out=$$(mktemp "$@.XXXXXX"); trap 'rm -f "$$out"' EXIT; swiftc $(SWIFT_FLAGS) Recorder.swift Microphone.swift Transcript.swift -o "$$out"; mv -f "$$out" "$@"

.PHONY: test
test: build
	@python3 test/preview.py

else ifeq ($(PHILBY_PLATFORM),Linux)
DIST := ../../dist
MODEL := vosk-model-en-us-0.22-lgraph
.PHONY: build test
build:
	@command -v arecord >/dev/null || { echo 'Install alsa-utils for microphone capture.' >&2; exit 1; }
	@mkdir -p "$(DIST)"
	@flock "$(DIST)/vosk.lock" $(MAKE) --no-print-directory "$(DIST)/vosk/.ready" "$(DIST)/$(MODEL)/am/final.mdl"

$(DIST)/vosk/.ready: Makefile
	@python3 -m venv "$(DIST)/vosk"
	@"$(DIST)/vosk/bin/pip" install 'vosk==0.3.45'
	@touch "$@"

$(DIST)/$(MODEL)/am/final.mdl:
	@work=$$(mktemp -d "$(DIST)/vosk-model.XXXXXX"); trap 'rm -rf "$$work"' EXIT; \
	curl -fL "https://alphacephei.com/vosk/models/$(MODEL).zip" -o "$$work/model.zip"; \
	unzip -q "$$work/model.zip" -d "$$work"; test -s "$$work/$(MODEL)/am/final.mdl"; \
	mv -T "$$work/$(MODEL)" "$(DIST)/$(MODEL)"

test:
	@python3 -B test/linux.py
else
.PHONY: build
build:
	@echo "Unsupported transcription platform: $(PHILBY_PLATFORM)" >&2; exit 1
endif
