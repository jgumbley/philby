import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const service = `import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
const server = createServer(socket => {
  createInterface({input: socket}).once('line', line => {
    const request = JSON.parse(line);
    const done = ['disconnect', 'close'].includes(request.op);
    const value = done ? {disconnected: true} : {pid: process.pid, ...request};
    const response = request.source === 'error()' ? {error: 'Lua fixture error'} : {value};
    socket.end(JSON.stringify(response) + '\\n');
    if (done) server.close();
  });
});
server.listen(process.env.OPENMW_SOCKET);`;

function workspace(t: TestContext) {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'philby-openmw-')));
  const frames = join(directory, 'frames');
  const toolkit = join(directory, 'toolkit');
  const world = join(directory, 'test world');
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG,
    PHILBY_ROOT: root, PHILBY_FRAMES_DIR: frames,
    PHILBY_TMUX_SOCKET: `philby-openmw-${process.pid}-${directory.slice(-6)}`, PHILBY_DETACHED: '1', STORYBOARD_TOOLKIT: toolkit,
  };
  t.after(() => {
    try { execFileSync('make', ['--no-print-directory', '-C', root, 'stop'], {env, stdio: 'pipe'}); }
    finally { rmSync(directory, {recursive: true, force: true}); }
  });
  for (const path of [toolkit, world, join(frames, 'one'), join(frames, 'two')]) mkdirSync(path, {recursive: true});
  writeFileSync(join(toolkit, 'Makefile'), 'openmw-serve:\n\t@exec node service.mjs\n');
  writeFileSync(join(toolkit, 'service.mjs'), service);
  function invoke(caller: string, op: string, args: string[] = [], input = '') {
    return JSON.parse(execFileSync('make', ['--no-print-directory', '-f', join(root, 'shared/Makefile'), `openmw-${op}`, ...args], {
      env: {...env, PHILBY_FRAME: caller}, cwd: join(frames, caller), input, encoding: 'utf8', stdio: 'pipe',
    }));
  }
  const tmux = (...args: string[]) => execFileSync('tmux', ['-L', env.PHILBY_TMUX_SOCKET, '-f', join(root, 'tmux/philby.conf'), ...args], {env, encoding: 'utf8'}).trim();
  return {invoke, frames, world, tmux};
}

test('shared OpenMW targets reuse one service across frames and preserve request inputs', t => {
  const {invoke, frames, world} = workspace(t);
  assert.throws(() => invoke('one', 'status'), /run openmw-connect/);
  const scene = 'storyboards/test/entry';
  const connect = ['WORLD=../../test world', `SCENE=${scene}`];
  const {pid} = invoke('one', 'connect', connect);
  assert.ok(Number.isInteger(pid) && pid > 1);
  assert.deepEqual(invoke('two', 'connect', connect), {pid, op: 'connect', caller: 'two', world, scene});
  assert.deepEqual(invoke('two', 'status'), {pid, op: 'status', caller: 'two'});

  const source = 'local text = "$HOME $(error expanded)"\nreturn text';
  writeFileSync(join(frames, 'two', 'input.lua'), source);
  assert.deepEqual(invoke('one', 'run', ['CONTEXT=player'], source), {pid, op: 'run', caller: 'one', source, context: 'player'});
  for (const args of [[`prompt=${source}`], [`PROMPT=${source}`], ['PROMPT_FILE=input.lua', 'prompt=unused']]) {
    assert.deepEqual(invoke('two', 'run', args, 'unused'), {pid, op: 'run', caller: 'two', source, context: 'global'});
  }
  assert.throws(() => invoke('two', 'run', [], 'error()'), /Lua fixture error/);
  assert.deepEqual(invoke('one', 'capture'), {pid, op: 'capture', caller: 'one', output: join(frames, 'one/tmp/openmw.png')});
  assert.deepEqual(invoke('two', 'capture', ['OUTPUT=my shot.png']), {pid, op: 'capture', caller: 'two', output: join(frames, 'two/my shot.png')});
  assert.deepEqual(invoke('two', 'disconnect'), {disconnected: true});
  assert.throws(() => invoke('one', 'status'), /run openmw-connect/);
});

test('openmw-play creates and reuses a background service while connect selects it', t => {
  const {invoke, tmux, world} = workspace(t);
  const scene = 'buildwas';
  const args = ['WORLD=../../test world', `SCENE=${scene}`];
  const play = {moment: 'river', state: join(world, 'river'), args: ['--data=$HOME $(error expanded)'], ready: 'RIVER_READY'};
  const input = JSON.stringify(play);
  const selected = () => tmux('display-message', '-p', '-t', 'philby:', '#{window_name}');
  tmux('new-session', '-d', '-s', 'philby', '-n', 'wiki', 'sleep', '120');
  for (const arg of args) assert.throws(() => invoke('one', 'play', [arg], input), /WORLD and SCENE/);
  assert.throws(() => invoke('one', 'play', args, '{'), /SyntaxError/);
  assert.equal(tmux('list-windows', '-t', 'philby', '-F', '#{window_name}'), 'wiki');
  const first = invoke('one', 'play', args, input);
  const {pid} = first;
  assert.ok(Number.isInteger(pid) && pid > 1);
  assert.deepEqual(first, {pid, op: 'play', caller: 'one', world, scene, play});
  assert.equal(selected(), 'wiki');
  assert.deepEqual(invoke('two', 'play', args, input), {...first, caller: 'two'});
  assert.equal(selected(), 'wiki');
  assert.equal(invoke('one', 'connect', args).pid, pid);
  assert.equal(selected(), '@openmw');
});
