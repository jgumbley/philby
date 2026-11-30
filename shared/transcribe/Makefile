SHELL := /bin/bash
.SHELLFLAGS := -eu -o pipefail -c
BIN := ../../dist/transcribe
SWIFT_FLAGS := -module-cache-path ../../dist/swift-module-cache -parse-as-library -O -target arm64-apple-macosx26.0 -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker Info.plist

.PHONY: build platform
build: platform $(BIN)
platform:
	@test "$$(uname -sm)" = "Darwin arm64" && test "$$(sw_vers -productVersion | cut -d. -f1)" -ge 26 || { echo 'Transcription requires Apple Silicon and macOS 26 or later.' >&2; exit 1; }
$(BIN): Recorder.swift Microphone.swift Transcript.swift Info.plist Makefile | platform
	@mkdir -p ../../dist
	@set -eu; out=$$(mktemp "$@.XXXXXX"); trap 'rm -f "$$out"' EXIT; swiftc $(SWIFT_FLAGS) Recorder.swift Microphone.swift Transcript.swift -o "$$out"; mv -f "$$out" "$@"

.PHONY: test
test: build
	@python3 test/preview.py
