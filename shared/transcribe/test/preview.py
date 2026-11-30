import os
from pathlib import Path
import shlex
import subprocess
import tempfile
import time


with tempfile.TemporaryDirectory(prefix="philby-preview-") as directory:
    work = Path(directory)
    main = work / "main.swift"
    main.write_text(r'''
import Darwin
import Foundation

setlocale(LC_CTYPE, "")
setbuf(stdout, nil)
precondition(Transcript.preview("short phrase", columns: 20) == "short phrase")
precondition(Transcript.preview("one two three four", columns: 12) == "three four")
precondition(Transcript.preview("abcdefgh", columns: 5) == "efgh")
precondition(Transcript.preview("東京 大阪 京都", columns: 7) == "京都")
precondition(Transcript.preview("line\nbreak", columns: 12) == "line break")
precondition(Transcript.preview("abc", columns: 1).isEmpty)
let transcript = try Transcript()
try Data().write(to: URL(fileURLWithPath: "ready"))
var step = 0
while let input = readLine() {
    let final = input.hasPrefix("!")
    try transcript.show(final ? String(input.dropFirst()) : input, final: final)
    step += 1
    try Data().write(to: URL(fileURLWithPath: "shown-\(step)"))
}
''')
    subprocess.run(["swiftc", "Transcript.swift", str(main), "-o", str(work / "preview")], check=True)
    command = ["tmux", "-S", str(work / "tmux.sock")]
    def tmux(*args):
        return subprocess.check_output([*command, *args], text=True)

    def show(step, text):
        commands.write(text + "\n")
        commands.flush()
        wait_for(f"shown-{step}")
        screen = tmux("capture-pane", "-p", "-J", "-S", "-", "-t", pane)
        return "\n".join(line.rstrip() for line in screen.splitlines()).strip()

    def wait_for(name):
        for _ in range(200):
            if (work / name).exists():
                return
            time.sleep(0.025)
        raise AssertionError(f"Recorder timed out waiting for {name}")

    fifo = work / "updates"
    os.mkfifo(fifo)
    start = "exec " + shlex.quote(str(work / "preview")) + " < updates"
    pane = tmux("-f", "/dev/null", "new-session", "-dP", "-F", "#{pane_id}",
                "-x", "26", "-y", "8", "-c", str(work), start).strip()
    try:
        commands = fifo.open("w")
        wait_for("ready")
        text = "the original phrase is longer than one row"
        screen = show(1, text)
        assert screen == "is longer than one row", repr(screen)
        screen = show(2, text + " again")
        assert screen == "longer than one row again", repr(screen)
        final = text + " revised"
        screen = show(3, "!" + final)
        assert screen == final, repr(screen)
        tmux("resize-window", "-t", pane, "-x", "15", "-y", "8")
        screen = show(4, "next provisional phrase")
        assert screen.splitlines()[-1] == "phrase", repr(screen)
        [transcript] = (work / "transcripts").glob("*.txt")
        assert transcript.read_text() == final + "\n"
    finally:
        tmux("kill-server")
