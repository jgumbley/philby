import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

import preview


class PreviewTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir=Path.cwd())
        self.addCleanup(tmp.cleanup)
        self.frame = Path(tmp.name)
        self.socket = str(self.frame / 'tmux')
        self.anchor = self.tmux('new-session', '-dP', '-F', '#{pane_id}', '-x', '160', '-y', '40', 'sleep 60')
        self.addCleanup(self.tmux, 'kill-server')

    def tmux(self, *args):
        return subprocess.check_output(['tmux', '-S', self.socket, '-f', '/dev/null', *args], text=True).strip()

    def launch(self, kind='', value='', anchor=None):
        env = dict(os.environ, TMUX=self.socket + ',0,0', TMUX_PANE=anchor or self.anchor,
                   PHILBY_ROOT=str(preview.SHARED.parent), PHILBY_FRAMES_DIR=str(self.frame.parent),
                   PHILBY_FRAME=self.frame.name, PREVIEW_KIND=kind, PREVIEW_VALUE=value,
                   MAKEFLAGS='', FILE='')
        result = subprocess.check_output(['make', '-s', '--no-print-directory', '-f', preview.SHARED / 'Makefile',
                                          'preview'], cwd=self.frame, env=env, text=True)
        return json.loads(result)

    def expect(self, pane, text):
        for _ in range(100):
            content = self.tmux('capture-pane', '-pt', pane)
            if text in content:
                return
            time.sleep(0.03)
        self.fail(content)

    def test_right_hand_pane_is_reused_and_link_data_stays_literal(self):
        launch = self.launch()
        pane = launch['pane']
        self.assertTrue(launch['started'])
        self.expect(pane, 'select a wiki link')
        self.assertGreater(int(self.tmux('display', '-pt', pane, '#{pane_left}')), 0)
        self.assertFalse(self.launch()['started'])
        literal = '$(shell touch injected)'
        self.assertEqual(self.launch('missing', literal)['pane'], pane)
        self.expect(pane, literal)
        self.assertFalse((self.frame / 'injected').exists())
        (self.frame / 'Makefile').write_text(
            'show:\n\t@echo target-page=$(PAGE) > ran\n'
            'fail:\n\t@echo boom >&2; exit 1\n'
        )
        self.assertEqual(self.launch('action', 'wiki-action-moment..show', pane)['pane'], pane)
        for _ in range(100):
            if len(self.tmux('list-panes').splitlines()) == 1:
                break
            time.sleep(0.03)
        self.assertEqual(len(self.tmux('list-panes').splitlines()), 1)
        self.assertEqual((self.frame / 'ran').read_text().strip(), 'target-page=moment')
        failed = self.launch('action', 'wiki-action-moment..fail')['pane']
        self.expect(failed, 'Enter to close preview')
        self.assertEqual(len(self.tmux('list-panes').splitlines()), 2)

    @patch('preview.tmux')
    @patch('preview.subprocess.Popen')
    @patch('preview.subprocess.run')
    def test_media_opens_to_the_right_in_sway(self, run, spawn, tmux):
        spawn.return_value.pid = 321
        for file in ('one image.png', 'animation.gif', 'clip.mp4', 'music.ogg'):
            run.reset_mock()
            spawn.reset_mock()
            receipt = preview.launch('file', file)
            run.assert_called_once_with(['swaymsg', 'split', 'h'], check=True, stdout=subprocess.DEVNULL)
            spawn.assert_called_once()
            args = spawn.call_args.args[0]
            self.assertEqual(args[0], 'mpv')
            self.assertIn('--gpu-context=wayland', args)
            self.assertEqual(args[-2:], ['--', file])
            self.assertEqual(receipt['pid'], 321)
        tmux.assert_not_called()

    @patch('preview.subprocess.Popen')
    @patch('preview.subprocess.run', side_effect=subprocess.CalledProcessError(1, 'swaymsg'))
    def test_failed_split_does_not_open_player(self, run, spawn):
        with self.assertRaises(subprocess.CalledProcessError):
            preview.launch('file', 'clip.mp4')
        spawn.assert_not_called()


if __name__ == '__main__':
    unittest.main()
