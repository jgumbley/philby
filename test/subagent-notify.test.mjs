import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { test } from 'node:test';
import notify from '../shared/subagent-notify.mjs';

const name = 'render-20261015-102030';
const verify = `make render-check RUN=tmp/${name}`;

function setup(t, overrides = {}) {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = {
    PHILBY_ROOT: '/test root', PHILBY_FRAME: 'buildwas', TMUX_PANE: '%42',
    PHILBY_SUBAGENT_ROLE: 'worker', PHILBY_SUBAGENT_NAME: name,
    PHILBY_SUBAGENT_VERIFY: verify, PHILBY_SUBAGENT_REPORT: '/report.md',
    ...overrides,
  };
  const events = {};
  const calls = [];
  const ctx = { hasUI: true, ui: { setWidget(key, lines) {
    assert.equal(key, 'philby-subagent');
    ctx.lines = lines;
  } } };
  notify({
    on(event, handler) { events[event] = handler; },
    async exec(command, args) {
      calls.push([command, ...args]);
      return { code: 0 };
    },
  });
  return { events, calls, ctx };
}

const stop = ['make', '--no-print-directory', '-f', '/test root/shared/Makefile',
  'subagent-stop', 'id=buildwas', 'PANE=%42'];

test('render worker stays marked through failed verification and stops once after notification', async (t) => {
  const dir = mkdtempSync('/tmp/notify-');
  const socket = `${dir}/notify.sock`;
  const { events, calls, ctx } = setup(t, { PHILBY_NOTIFY_SOCKET: socket });
  const server = createServer((client) => client.once('data', (data) => {
    calls.push(JSON.parse(data));
    client.end('ok\n');
  }));
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  server.listen(socket);
  await once(server, 'listening');
  events.agent_start({}, ctx);
  assert.deepEqual(ctx.lines, ['⚡']);
  events.tool_execution_start({ toolCallId: 'check', args: { command: verify } });
  await events.tool_execution_end({ toolCallId: 'check', toolName: 'bash', isError: true }, ctx);
  assert.deepEqual(ctx.lines, ['⚡', 'verify: FAIL']);
  assert.deepEqual(calls, []);
  await events.agent_settled({}, ctx);
  await events.agent_settled({}, ctx);
  assert.deepEqual(ctx.lines, ['verify: FAIL']);
  assert.deepEqual(calls, [
    { op: 'input', content: `Subagent ${name} (worker) finished. Output: /report.md` }, stop,
  ]);
});

test('aborted headless render still stops if notification fails', async (t) => {
  const { events, calls } = setup(t, { PHILBY_NOTIFY_SOCKET: '/dev/null/unreachable' });
  events.agent_start({}, { hasUI: false });
  await events.agent_settled({ aborted: true }, { hasUI: false });
  assert.deepEqual(calls, [stop]);
});

test('successful render stops even without a notification socket', async (t) => {
  const { events, calls } = setup(t);
  await events.agent_settled({});
  assert.deepEqual(calls, [stop]);
});

for (const overrides of [
  { PHILBY_FRAME: '' },
  { PHILBY_SUBAGENT_ROLE: 'reviewer' },
  { PHILBY_SUBAGENT_NAME: 'render-review', PHILBY_SUBAGENT_VERIFY: 'make render-check RUN=tmp/render-review' },
  { PHILBY_SUBAGENT_VERIFY: 'make render-check RUN=tmp/render-20261015-102031' },
  { PHILBY_SUBAGENT_VERIFY: '' },
  { TMUX_PANE: '' },
  { TMUX_PANE: 'other' },
]) {
  test(`no cleanup for ${JSON.stringify(overrides)}`, async (t) => {
    const { events, calls, ctx } = setup(t, overrides);
    if (!('TMUX_PANE' in overrides)) assert.equal(events.agent_start, undefined);
    await events.agent_settled({}, ctx);
    assert.deepEqual(calls, []);
  });
}
