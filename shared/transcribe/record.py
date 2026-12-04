import json
import os
import select
import signal
import subprocess
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path


def open_transcript():
    directory = Path("transcripts")
    directory.mkdir(mode=0o700, exist_ok=True)
    parent = os.open(directory, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H%M%SZ")
        name = f"{stamp}-{uuid.uuid4().hex[:8]}.txt"
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                     0o600, dir_fd=parent)
        return directory / name, os.fdopen(fd, "w", buffering=1, encoding="utf-8")
    finally:
        os.close(parent)


def display(text):
    try:
        print(text, end="", flush=True)
    except OSError:
        pass


def commit(file, result):
    line = json.loads(result)["text"].strip()
    if line:
        file.write(line + "\n")
    display("\r\033[2K" + line + "\n")


def preview(line):
    if sys.stdout.isatty():
        width = max(0, os.get_terminal_size().columns - 1)
        start = max(0, len(line) - width)
        if start and line[start - 1] != " " and " " in line[start:]:
            start = line.index(" ", start) + 1
        display("\r\033[2K\033[?7l" + line[start:] + "\r\033[?7h")


def record(recognizer):
    stopped = False
    microphone = None

    def stop(*_):
        nonlocal stopped
        stopped = True
        if microphone is not None:
            microphone.terminate()

    for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, stop)

    command = ["arecord", "-q", "-t", "raw", "-f", "S16_LE", "-c", "1", "-r", "16000"]
    with subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          start_new_session=True) as microphone:
        try:
            if stopped:
                stop()
            path, file = open_transcript()
            with file:
                display(f"Recording → {path}\n")
                pending = b""
                while True:
                    inputs = [microphone.stdout] if stopped else [microphone.stdout, sys.stdin]
                    ready, _, _ = select.select(inputs, [], [], 0.2)
                    if sys.stdin in ready:
                        stop()
                    if microphone.stdout not in ready:
                        continue
                    data = os.read(microphone.stdout.fileno(), 8192)
                    if not data:
                        break
                    data = pending + data
                    end = len(data) - len(data) % 2
                    pending = data[end:]
                    if end and recognizer.AcceptWaveform(data[:end]):
                        commit(file, recognizer.Result())
                    elif end and not stopped:
                        preview(json.loads(recognizer.PartialResult())["partial"])
                commit(file, recognizer.FinalResult())
                status = microphone.wait()
                if not stopped or status not in (0, 1, -signal.SIGTERM):
                    raise RuntimeError(f"Microphone capture ended (arecord exit {status}).")
        finally:
            microphone.terminate()


if __name__ == "__main__":
    from vosk import KaldiRecognizer, Model

    try:
        model = Path(sys.prefix).parent / "vosk-model-en-us-0.22-lgraph"
        record(KaldiRecognizer(Model(str(model)), 16000))
    except Exception as error:
        sys.exit(f"Transcription failed: {error}")
