import io
import os
import sys
from contextlib import redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from record import commit, open_transcript, preview


with TemporaryDirectory(prefix="philby-transcribe-") as directory:
    previous = Path.cwd()
    os.chdir(directory)
    try:
        path, transcript = open_transcript()
        screen = io.StringIO()
        with transcript, redirect_stdout(screen):
            with patch.object(screen, "isatty", return_value=True), \
                    patch("os.get_terminal_size", return_value=os.terminal_size((12, 5))):
                preview("one two three four")
            assert "three four" in screen.getvalue()
            assert "two" not in screen.getvalue()
            assert path.read_text() == ""
            commit(transcript, '{"text":"  complete phrase  "}')
            commit(transcript, '{"text":""}')
        assert path.read_text() == "complete phrase\n"
        assert path.stat().st_mode & 0o077 == 0
    finally:
        os.chdir(previous)
