import math
import os
import select
import signal
import subprocess
import sys
import uuid
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from queue import SimpleQueue

RATE = 16000
WINDOW = 512
GLYPHS = "▁▂▃▄▅▆▇█"
BARS = 6
MODEL = Path(sys.prefix).parent / "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8"


def load_models():
    import sherpa_onnx

    config = sherpa_onnx.VadModelConfig()
    config.sample_rate = RATE
    config.silero_vad.model = str(MODEL.parent / "silero_vad.onnx")
    config.silero_vad.window_size = WINDOW
    vad = sherpa_onnx.VoiceActivityDetector(config)
    recognizer = sherpa_onnx.OfflineRecognizer.from_transducer(
        encoder=str(MODEL / "encoder.int8.onnx"),
        decoder=str(MODEL / "decoder.int8.onnx"),
        joiner=str(MODEL / "joiner.int8.onnx"),
        tokens=str(MODEL / "tokens.txt"),
        model_type="nemo_transducer", num_threads=4, provider="cpu",
    )
    return vad, recognizer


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


def preview(line):
    if sys.stdout.isatty():
        display("\r\033[2K" + (f"\033[?7l\033[2m{line}\033[0m\r\033[?7h" if line else ""))


def commit(file, text):
    line = text.strip()
    if line:
        file.write(line + "\n")
        preview("")
        display(line + "\n")


def samples(frame):
    import numpy as np

    return np.frombuffer(frame, dtype="<i2").astype(np.float32) / 32768


def windows(chunks):
    pending = b""
    size = WINDOW * 2
    for chunk in chunks:
        data = pending + chunk
        end = len(data) - len(data) % size
        for offset in range(0, end, size):
            yield data[offset:offset + size]
        pending = data[end:]
    if len(pending) >= 2:
        yield pending[:len(pending) // 2 * 2].ljust(size, b"\0")


def meter(frame, history):
    import numpy as np

    pcm = np.frombuffer(frame, dtype="<i2").astype(np.float32)
    rms = float(np.sqrt(np.mean(pcm * pcm)) / 32768) if pcm.size else 0.0
    scale = min(max((20 * math.log10(max(rms, 1e-4)) + 60) / 60, 0), 1)
    history.append(GLYPHS[round(scale * (len(GLYPHS) - 1))])
    return "".join(history)


def transcribe(chunks, vad, recognizer, file):
    def decode():
        while not vad.empty():
            preview("Transcribing…")
            stream = recognizer.create_stream()
            stream.accept_waveform(RATE, vad.front.samples)
            vad.pop()
            recognizer.decode_stream(stream)
            commit(file, stream.result.text)

    history = deque(GLYPHS[0] * BARS, maxlen=BARS)
    status = ""
    active = None
    frames = 0
    speaking = 0
    try:
        for frame in windows(chunks):
            vad.accept_waveform(samples(frame))
            if not vad.empty():
                decode()
                status = ""
                speaking = 0
            speaking = speaking + WINDOW if vad.is_speech_detected() else 0
            bars = meter(frame, history)
            state = speaking > 0
            line = (f"Speaking… {bars} ({speaking / RATE:.1f}s)" if speaking
                    else f"Listening… {bars}")
            frames += 1
            if state != active or (frames % 3 == 0 and line != status):
                preview(line)
                status, active = line, state
        vad.flush()
        decode()
    finally:
        preview("")


def record():
    stopped = False
    microphone = None

    def stop(*_):
        nonlocal stopped
        stopped = True
        if microphone is not None:
            microphone.terminate()

    for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, stop)

    preview("Loading model…")
    try:
        vad, recognizer = load_models()
    finally:
        preview("")
    if stopped:
        return

    command = ["arecord", "-q", "-t", "raw", "-f", "S16_LE", "-c", "1", "-r", str(RATE)]
    with subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          start_new_session=True) as microphone:
        try:
            if stopped:
                stop()
            path, file = open_transcript()
            with file, ThreadPoolExecutor(max_workers=1) as worker:
                display(f"Recording → {path}\n")
                audio = SimpleQueue()
                job = worker.submit(transcribe, iter(audio.get, None), vad, recognizer, file)
                try:
                    while not job.done():
                        inputs = [microphone.stdout] if stopped else [microphone.stdout, sys.stdin]
                        ready, _, _ = select.select(inputs, [], [], 0.2)
                        if sys.stdin in ready:
                            stop()
                        if microphone.stdout in ready:
                            data = os.read(microphone.stdout.fileno(), 8192)
                            if not data:
                                break
                            audio.put(data)
                finally:
                    audio.put(None)
                job.result()
                status = microphone.wait()
                if not stopped or status not in (0, 1, -signal.SIGTERM):
                    raise RuntimeError(f"Microphone capture ended (arecord exit {status}).")
        finally:
            microphone.terminate()


if __name__ == "__main__":
    try:
        record()
    except Exception as error:
        sys.exit(f"Transcription failed: {error}")
