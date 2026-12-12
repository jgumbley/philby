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
DIST := $(abspath ../../dist)
PY := $(DIST)/transcribe-py
MODEL := sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8
MODELS := https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models
.PHONY: build test
build:
	@command -v arecord >/dev/null || { echo 'Install alsa-utils for microphone capture.' >&2; exit 1; }
	@mkdir -p "$(DIST)"
	@flock "$(DIST)/transcribe.lock" $(MAKE) --no-print-directory "$(PY)/.ready" "$(DIST)/$(MODEL)/tokens.txt" "$(DIST)/silero_vad.onnx"

$(PY)/.ready: Makefile
	@python3 -m venv "$(PY)"
	@"$(PY)/bin/python" -m pip install 'sherpa-onnx==2.0.4' numpy
	@touch "$@"

$(DIST)/$(MODEL)/tokens.txt:
	@work=$$(mktemp -d "$(DIST)/parakeet.XXXXXX"); trap 'rm -rf "$$work"' EXIT; \
	curl -fsSL "$(MODELS)/$(MODEL).tar.bz2" | tar -xj -C "$$work"; \
	for file in tokens.txt {encoder,decoder,joiner}.int8.onnx; do test -s "$$work/$(MODEL)/$$file"; done; \
	mv -T "$$work/$(MODEL)" "$(DIST)/$(MODEL)"

$(DIST)/silero_vad.onnx:
	@work=$$(mktemp -d "$(DIST)/silero.XXXXXX"); trap 'rm -rf "$$work"' EXIT; \
	curl -fsSL "$(MODELS)/silero_vad.onnx" -o "$$work/silero_vad.onnx"; \
	test -s "$$work/silero_vad.onnx"; mv -T "$$work/silero_vad.onnx" "$@"

test:
	@python3 -B test/linux.py
else
.PHONY: build
build:
	@echo "Unsupported transcription platform: $(PHILBY_PLATFORM)" >&2; exit 1
endif
