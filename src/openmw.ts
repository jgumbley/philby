import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { readPrompt } from './config.js';
import { type Command, requestSocket } from './ipc.js';
import { closeServicePane, focusPane, openService, serviceSocket, serviceViews, waitForServiceExit } from '../tmux/index.js';

const view = () => serviceViews().find(item => item.name === 'openmw');

function start(path: string, focus: boolean) {
  const current = view();
  if (current && !current.dead) {
    if (focus) focusPane(current.pane);
    return current.pane;
  }
  const toolkit = process.env.OPENMW_TOOLKIT;
  if (!toolkit || !existsSync(join(toolkit, 'Makefile'))) throw Error('Set STORYBOARD_TOOLKIT to the Storyboard toolkit directory');
  const display = ['SWAYSOCK', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'SDL_VIDEODRIVER']
    .filter(key => process.env[key]).map(key => `${key}=${process.env[key]}`);
  return openService('openmw', ['env', '-u', 'WORLD', '-u', 'MAKEFLAGS', ...display, `OPENMW_SOCKET=${path}`, 'make', '--no-print-directory', 'openmw-serve'], resolve(toolkit), focus).pane;
}

async function openmw(op: string) {
  const { WORLD, SCENE, CONTEXT, OUTPUT, PHILBY_FRAME } = process.env;
  const command: Command = { op, caller: PHILBY_FRAME || 'shell' };
  if (WORLD) command.world = resolve(WORLD);
  if (SCENE) command.scene = SCENE;
  if (op === 'play') {
    if (!WORLD || !SCENE) throw Error('Supply WORLD and SCENE for openmw-play');
    if (process.stdin.isTTY) throw Error('Supply the OpenMW play request as JSON on stdin');
    command.play = JSON.parse(readFileSync(0, 'utf8'));
  }
  if (op === 'run') {
    const source = readPrompt();
    if (!source.trim()) throw Error('Supply Lua via PROMPT_FILE, prompt, or stdin');
    command.source = source;
    command.context = CONTEXT || 'global';
  }
  if (op === 'capture') command.output = resolve(OUTPUT || 'tmp/openmw.png');
  const path = serviceSocket('openmw');
  const pane = op === 'connect' || op === 'play' ? start(path, op === 'connect') : undefined;
  const stopping = op === 'disconnect' || op === 'close';
  const prior = stopping ? view() : undefined;
  if (op === 'disconnect' && (!prior || prior.dead)) {
    if (prior) closeServicePane('openmw', prior.pane, prior.pid);
    return { disconnected: true };
  }
  const deadline = Date.now() + 10000;
  for (;;) {
    try {
      const result = await requestSocket(path, command, 'OpenMW', 90000);
      if (prior) await waitForServiceExit(prior);
      return result;
    } catch (error) {
      if (!['ENOENT','ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code || '')) throw error;
      if (!pane) throw Error('No OpenMW pane connected, run openmw-connect');
      const current = view();
      if (!current || current.dead || current.pane !== pane || Date.now() >= deadline) {
        throw Error(`OpenMW service failed to start, inspect pane ${pane}`);
      }
      await sleep(50);
    }
  }
}

try {
  const result = await openmw(process.argv[2]);
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(String(error));
  process.exitCode = 1;
}
