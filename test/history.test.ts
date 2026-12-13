import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';

const execFileAsync = promisify(execFile);
const repoRoot = new URL('../..', import.meta.url).pathname;
const directory = mkdtempSync(join(tmpdir(), 'philby-history-'));
process.env.PHILBY_ROOT = directory;
process.env.PHILBY_FRAMES_DIR = join(directory, 'frames');
cpSync(new URL('../../.env.schema', import.meta.url), join(directory, '.env.schema'));
const agentRules = readFileSync(new URL('../../AGENTS.md', import.meta.url), 'utf8').trim();
writeFileSync(join(directory, 'AGENTS.md'), agentRules);
const guidance = readFileSync(new URL('../../FRAME.md', import.meta.url), 'utf8').trim();
writeFileSync(join(directory, 'FRAME.md'), guidance);
cpSync(new URL('../../shared/frame', import.meta.url), join(directory, 'shared', 'frame'), { recursive: true });
writeFileSync(join(directory, 'shared', 'Makefile'), readFileSync(new URL('../../shared/Makefile', import.meta.url), 'utf8'));

const { Frame, ctx } = await import('../src/frame.js');
const renderHistory = (database: string) => execFileSync(join(repoRoot, 'target', 'release', 'panes'), ['history', database], { encoding: 'utf8' });
const { paths } = await import('../src/store.js');
const model = { provider: 'test', modelId: 'test' };

function fixture(responses: Parameters<ReturnType<typeof fauxProvider>['setResponses']>[0]) {
  const faux = fauxProvider({ provider: 'test', models: [{ id: 'test' }], tokensPerSecond: 10000 });
  faux.setResponses(responses);
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}

test('renderHistory projects sessions, compactions, tool calls and clipped tool outputs while omitting system prompts and thinking', async () => {
  const bigOutput = 'Z'.repeat(600);
  const models = fixture([
    fauxAssistantMessage([
      { type: 'thinking', thinking: 'private-chain-of-thought' },
      { type: 'text', text: 'Checking output.' },
      fauxToolCall('bash', { command: `printf '%s' '${bigOutput}'` })
    ], { stopReason: 'toolUse' }),
    fauxAssistantMessage('First session complete.'),
    fauxAssistantMessage('Compacted summary of session one.'),
    fauxAssistantMessage('Second session complete.')
  ]);
  const p = await Frame.open('timeline', models, model);
  try {
    const db = join(paths(p.id).state, 'durable.sqlite');
    assert.equal((await (await p.conversation.submit({ type: 'input', content: 'first prompt' }, ctx)).wait(ctx)).status, 'done');
    for (const content of ['older-context', 'filler '.repeat(10000)]) {
      await p.conversation.submit({ type: 'write', entry: { kind: 'fixture', model: [{ role: 'user', content, timestamp: Date.now() }] } }, ctx);
    }
    await p.conversation.submit({ type: 'write', entry: { kind: 'philby.command', data: { command: '/listen' }, model: [{ role: 'user', content: 'User ran /listen.', timestamp: Date.now() }] } }, ctx);
    const compactTask = await p.conversation.compact(undefined, ctx);
    await p.harness.waitForTask(compactTask, ctx);
    await p.operation({ op: 'new' });
    assert.equal((await (await p.conversation.submit({ type: 'input', content: 'second prompt' }, ctx)).wait(ctx)).status, 'done');

    const output = renderHistory(db);
    assert.match(output, /^--- session 1 ---\n/m);
    assert.match(output, /\[#\d+ \d{4}-\d{2}-\d{2} \d{2}:\d{2} user\]\nfirst prompt/);
    assert.match(output, /\[#\d+ \d{4}-\d{2}-\d{2} \d{2}:\d{2} assistant\]\nChecking output\.\n> bash /);
    assert.match(output, /\[#\d+ \d{4}-\d{2}-\d{2} \d{2}:\d{2} tool:bash\] Z{400}… \(\+\d+ chars\)/);
    assert.match(output, /\[#\d+ \d{4}-\d{2}-\d{2} \d{2}:\d{2} command\]\nUser ran \/listen\./);
    assert.match(output, /\[#\d+ \d{4}-\d{2}-\d{2} \d{2}:\d{2} compaction\]\n[\s\S]*Compacted summary of session one\./);
    assert.match(output, /^--- session 2 \(reset #\d+\) ---$/m);
    assert.match(output, /\[#\d+ \d{4}-\d{2}-\d{2} \d{2}:\d{2} user\]\nsecond prompt/);
    assert.match(output, /\[#\d+ \d{4}-\d{2}-\d{2} \d{2}:\d{2} assistant\]\nSecond session complete\./);
    assert.ok(!output.includes('private-chain-of-thought'));
    assert.ok(!output.includes(agentRules));
    assert.ok(!output.includes(guidance));
  } finally {
    await p.close();
  }
});

test('shared history target reads the active or named frame and fails visibly when missing', async () => {
  const models = fixture([fauxAssistantMessage('recorded answer')]);
  const p = await Frame.open('via-make', models, model);
  try {
    assert.equal((await (await p.conversation.submit({ type: 'input', content: 'recorded question' }, ctx)).wait(ctx)).status, 'done');
    const sharedMakefile = join(repoRoot, 'shared', 'Makefile');
    const baseEnv = { ...process.env, PHILBY_ROOT: directory, PHILBY_FRAMES_DIR: join(directory, 'frames'), id: undefined, PHILBY_FRAME: undefined };

    const fromFrame = await execFileAsync('make', ['-f', sharedMakefile, 'history'], {
      cwd: paths(p.id).tools,
      env: { ...baseEnv, PHILBY_FRAME: p.id }
    });
    assert.match(fromFrame.stdout, /^--- session 1 ---\n/);
    assert.match(fromFrame.stdout, /recorded question/);
    assert.match(fromFrame.stdout, /recorded answer/);
    assert.doesNotMatch(fromFrame.stdout, /Entering directory/);

    const byId = await execFileAsync('make', ['-f', sharedMakefile, 'history', `id=${p.id}`], {
      cwd: directory,
      env: baseEnv
    });
    assert.equal(byId.stdout, fromFrame.stdout);

    await assert.rejects(
      execFileAsync('make', ['-f', sharedMakefile, 'history'], { cwd: directory, env: baseEnv }),
      /Run history from a frame or supply id=<frame>/
    );
    await assert.rejects(
      execFileAsync('make', ['-f', sharedMakefile, 'history', 'id=absent'], { cwd: directory, env: baseEnv }),
      /History database not found/
    );
  } finally {
    await p.close();
  }
});

test.after(() => rmSync(directory, { recursive: true, force: true }));
