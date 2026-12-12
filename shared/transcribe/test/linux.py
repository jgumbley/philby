import io
import signal
import struct
import sys
import unittest
from collections import deque
from contextlib import chdir, redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from types import SimpleNamespace
from unittest.mock import Mock, call, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import record


class Vad:
    def __init__(self):
        self.speech = b""
        self.front = None

    def accept_waveform(self, frame):
        if any(frame):
            self.speech += frame
        else:
            self.flush()

    def is_speech_detected(self):
        return bool(self.speech)

    def flush(self):
        if self.speech:
            self.front = SimpleNamespace(samples=self.speech)
            self.speech = b""

    def empty(self):
        return self.front is None

    def pop(self):
        self.front = None


class RecorderTest(unittest.TestCase):
    def setUp(self):
        self.enterContext(chdir(self.enterContext(TemporaryDirectory())))
        self.screen = self.enterContext(redirect_stdout(io.StringIO()))

    def test_transcript(self):
        path, transcript = record.open_transcript()
        with transcript:
            self.assertRegex(str(path), r"^transcripts/\d{4}-\d\d-\d\dT\d{6}Z-[a-f0-9]{8}\.txt$")
            self.assertEqual(path.parent.stat().st_mode & 0o777, 0o700)
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            record.preview("Listening…")
            record.commit(transcript, "  complete phrase  ")
            record.commit(transcript, "   ")
            self.assertEqual(path.read_text(), "complete phrase\n")
            self.assertEqual(self.screen.getvalue(), "complete phrase\n")

    def test_reject_symlink(self):
        Path("transcripts").symlink_to(Path.cwd(), target_is_directory=True)
        with self.assertRaises(OSError):
            record.open_transcript()

    def test_windows(self):
        frame = b"\x01\x02" * 512
        chunks = [frame[:3], frame[3:] + frame + b"\x04\x05\x06"]
        self.assertEqual(list(record.windows(chunks)), [frame, frame, b"\x04\x05" + bytes(1022)])

    def meter(self, amplitude, history=None):
        history = history if history is not None else deque(record.GLYPHS[0] * record.BARS,
                                                            maxlen=record.BARS)
        return record.meter(struct.pack(f"<{record.WINDOW}h", *([amplitude] * record.WINDOW)), history)

    def test_meter_levels(self):
        self.assertEqual(self.meter(0), record.GLYPHS[0] * record.BARS)
        self.assertEqual(self.meter(32767), record.GLYPHS[0] * (record.BARS - 1) + record.GLYPHS[-1])
        self.assertIn(self.meter(700)[-1], record.GLYPHS[1:4])
        self.assertLess(record.GLYPHS.index(self.meter(700)[-1]), record.GLYPHS.index(self.meter(7000)[-1]))

    def test_meter_rolls(self):
        history = deque(record.GLYPHS[0] * record.BARS, maxlen=record.BARS)
        self.meter(0, history)
        self.assertEqual(self.meter(32767, history),
                         record.GLYPHS[0] * (record.BARS - 1) + record.GLYPHS[-1])

    def test_status_without_tty(self):
        recognizer = Mock()
        recognizer.create_stream.return_value.result.text = "Hi."
        with patch("record.samples", side_effect=lambda frame: frame):
            record.transcribe(iter([b"\x01\x02" * 512]), Vad(), recognizer, Mock())
        self.assertNotIn("\033", self.screen.getvalue())

    def microphone(self, recognizer, status):
        self.enterContext(patch("record.load_models", return_value=(Vad(), recognizer)))
        self.enterContext(patch("record.samples", side_effect=lambda frame: frame))
        self.signals = self.enterContext(patch("signal.signal"))
        process = self.enterContext(patch("subprocess.Popen")).return_value.__enter__.return_value
        process.wait.return_value = status
        return process

    def test_capture_during_decode_and_flush_on_stop(self):
        decoding, drained = Event(), Event()
        first, last = b"a" * 2048, b"b" * 1024
        recognizer = Mock()
        process = self.microphone(recognizer, -signal.SIGTERM)

        def decode(stream):
            decoding.set()
            self.assertTrue(drained.wait(2))
            stream.result.text = "First." if recognizer.decode_stream.call_count == 1 else "Last."

        def reads():
            yield first + bytes(1024)
            self.assertTrue(decoding.wait(2))
            yield last
            drained.set()
            yield b""

        recognizer.decode_stream.side_effect = decode
        pipe = process.stdout
        ready = [([pipe], [], []), ([pipe, sys.stdin], [], []), ([pipe], [], [])]
        with patch.object(self.screen, "isatty", return_value=True), \
                patch("select.select", side_effect=ready), patch("os.read", side_effect=reads()):
            record.record()
        self.assertEqual({c.args[0] for c in self.signals.call_args_list},
                         {signal.SIGHUP, signal.SIGTERM, signal.SIGINT})
        self.assertEqual(recognizer.create_stream.return_value.accept_waveform.call_args_list,
                         [call(16000, first), call(16000, last)])
        path, = Path("transcripts").glob("*.txt")
        self.assertEqual(path.read_text(), "First.\nLast.\n")
        output = self.screen.getvalue()
        clear = "\r\033[2K"
        self.assertTrue(output.startswith(clear + "\033[?7l\033[2mLoading model…\033[0m\r\033[?7h"
                                          + clear + f"Recording → {path}\n"))
        self.assertRegex(output, r"Speaking… [▁▂▃▄▅▆▇█]{6} \(0\.\ds\)")
        self.assertRegex(output, r"Listening… [▁▂▃▄▅▆▇█]{6}")
        self.assertEqual(output.count("Transcribing…"), 2)
        self.assertIn(clear + "First.\n" + clear + "\033[?7l\033[2mListening…", output)
        self.assertTrue(output.endswith(clear + "Last.\n" + clear))

    def test_unexpected_capture_exit(self):
        process = self.microphone(Mock(), 1)
        with patch("select.select", return_value=([process.stdout], [], [])), \
                patch("os.read", return_value=b""), self.assertRaisesRegex(RuntimeError, "arecord exit 1"):
            record.record()
        self.assertNotIn("\033", self.screen.getvalue())


if __name__ == "__main__":
    unittest.main()
