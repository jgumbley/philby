import fcntl
import json
import mimetypes
import os
from pathlib import Path
import subprocess
import sys


SHARED = Path(__file__).resolve().parent


def tmux(*args):
    return subprocess.check_output(['tmux', *args], text=True).strip()


def launch(kind, value):
    if kind == 'file':
        media = mimetypes.guess_type(value)[0]
        if media and media.startswith(('image/', 'video/', 'audio/')):
            subprocess.run(['swaymsg', 'split', 'h'], check=True, stdout=subprocess.DEVNULL)
            player = subprocess.Popen(
                ['mpv', '--no-config', '--gpu-context=wayland', '--no-terminal', '--force-window=yes',
                 '--image-display-duration=inf', '--loop-file=inf', '--', value],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                start_new_session=True)
            return {'name': 'preview', 'pid': player.pid, 'started': True}
    anchor = os.environ['TMUX_PANE']
    panes = tmux('list-panes', '-t', anchor, '-F', '#{pane_id} #{@philby_preview}')
    pane = next((line.split()[0] for line in panes.splitlines() if line.endswith(' preview')), None)
    started = pane is None
    if started or kind:
        args = ['-c', str(Path.cwd())]
        for key in ('PHILBY_ROOT', 'PHILBY_FRAMES_DIR', 'PHILBY_FRAME'):
            args.extend(['-e', f'{key}={os.environ[key]}'])
        args.extend([sys.executable, '-B', __file__, kind, value])
        if started:
            pane = tmux('split-window', '-dhP', '-F', '#{pane_id}', '-t', anchor, *args)
            tmux('set-option', '-p', '-t', pane, '@philby_preview', 'preview')
        else:
            tmux('respawn-pane', '-k', '-t', pane, *args)
    return {'name': 'preview', 'pane': pane, 'started': started}


def read_text(content):
    subprocess.run(['nvim', '-u', 'NONE', '-i', 'NONE', '-n', '-M', '-c', 'set wrap linebreak', '-'],
                   input=content, check=True)


def view(kind, value):
    make = ['make', '--no-print-directory', '-s', '-f']
    if kind == 'page':
        os.environ.update(PHILBY_PREVIEW_PAGE=value, PHILBY_WIKI_PREVIEW='1')
        subprocess.run([*make, SHARED / 'graphwiki/Makefile', 'wiki-browse', 'GRAPH_ROOT=wiki'], check=True)
    elif kind == 'action':
        print(f'⚡ {value}', flush=True)
        subprocess.run([*make, SHARED / 'panes/Makefile', '--', value], check=True)
    elif kind == 'file':
        read_text(Path(value).read_bytes())
    elif kind == 'web':
        html = subprocess.check_output(['curl', '-fsSL', '--max-time', '20', '--proto', '=http,https', '--', value])
        read_text(subprocess.check_output(['uvx', 'html2text'], input=html))
    elif kind in ('frame', 'missing'):
        print(''.join(c for c in value if c.isprintable()) if kind == 'frame' else f'Unresolved link: {value!r}')
    elif kind:
        raise ValueError(f'Unknown preview kind: {kind}')
    else:
        print('Preview · select a wiki link')


if __name__ == '__main__':
    if len(sys.argv) == 1:
        lock = os.open('.', os.O_RDONLY)
        fcntl.flock(lock, fcntl.LOCK_EX)
        file = os.environ.get('FILE')
        kind = os.environ.get('PREVIEW_KIND')
        if kind:
            receipt = launch(kind, os.environ['PREVIEW_VALUE'])
        elif file:
            receipt = launch('file', str(Path(file).resolve(strict=True)))
        else:
            receipt = launch('', '')
        print(json.dumps(receipt))
    else:
        try:
            view(*sys.argv[1:])
        except (OSError, ValueError, subprocess.CalledProcessError) as error:
            print(error, file=sys.stderr)
            input('Enter to close preview ')
        else:
            if sys.argv[1] != 'action':
                input('Enter to close preview ')
