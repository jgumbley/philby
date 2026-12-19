import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import { PALETTE, createKeysApp } from '../keys.mjs';

function fakeTerminal(columns = 88, rows = 36) {
  let onInput;
  let onResize;
  const writes = [];
  return {
    writes,
    get columns() { return columns; },
    get rows() { return rows; },
    get kittyProtocolActive() { return false; },
    start(inputCb, resizeCb) {
      onInput = inputCb;
      onResize = resizeCb;
    },
    stop() {},
    async drainInput() {},
    write(data) { writes.push(data); },
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
    setProgramStatus() {},
    send(data) { onInput?.(data); },
    resize(nextCols, nextRows) {
      columns = nextCols;
      rows = nextRows;
      onResize?.();
    },
  };
}

function plainScreen(app) {
  return app.tui.getScreenLines().map(line => stripTerminalSequences(line)).join('\n');
}

test('renders minimalist Nintendo-coloured Philby keys reference by default', () => {
  const term = fakeTerminal(90, 42);
  let exited = false;
  const app = createKeysApp(term, { colorMode: 'truecolor', onExit: () => { exited = true; } });
  app.start();

  const raw = app.tui.getScreenLines().join('\n');
  for (const key of ['red', 'yellow', 'green', 'blue']) {
    const { r, g, b } = PALETTE[key];
    assert.ok(raw.includes(`38;2;${r};${g};${b}`) || raw.includes(`48;2;${r};${g};${b}`), `expected ${key} RGB sequence`);
  }

  const text = plainScreen(app);
  assert.match(text, /PHILBY/);
  assert.match(text, /1 · Keys/);
  assert.match(text, /2 · Getting Started/);
  for (const heading of ['WORKSPACE', 'PROMPT', 'COMMANDS', 'PANES']) {
    assert.ok(text.includes(heading), `missing section ${heading}`);
  }
  for (const item of ['Ctrl+Home', 'Ctrl+End', 'Shift+Enter', 'Ctrl+O', '/keys', '/git', '/wiki', '/listen', '/model', '/new', '/stop', '/close', '/quit']) {
    assert.ok(text.includes(item), `missing key or command ${item}`);
  }

  assert.equal(exited, false);
  term.send('q');
  assert.equal(exited, true);
});

test('switches between Keys and Getting Started tutorial via keys and mouse', () => {
  const term = fakeTerminal(88, 38);
  let exits = 0;
  const app = createKeysApp(term, { colorMode: 'truecolor', onExit: () => { exits += 1; } });
  app.start();

  assert.equal(app.activeTab, 'keys');
  term.send('\t');
  app.tui.renderNow();
  assert.equal(app.activeTab, 'start');

  const tutorial = plainScreen(app);
  for (const step of ['Frame Your Focus', 'Talk & Steer Live', 'Move Across Windows', 'Compound Capabilities', 'Reset Context, Keep Progress']) {
    assert.ok(tutorial.includes(step), `missing tutorial step ${step}`);
  }
  assert.match(tutorial, /SCOPE\.md/);
  assert.match(tutorial, /Makefile/);

  term.send('1');
  app.tui.renderNow();
  assert.equal(app.activeTab, 'keys');

  const tabRowIndex = app.tui.getScreenLines().findIndex(line => stripTerminalSequences(line).includes('2 · Getting Started'));
  const plainRow = stripTerminalSequences(app.tui.getScreenLines()[tabRowIndex]);
  const clickX = plainRow.indexOf('2 · Getting Started') + 2;
  term.send(`\x1b[<0;${clickX + 1};${tabRowIndex + 1}M`);
  term.send(`\x1b[<0;${clickX + 1};${tabRowIndex + 1}m`);
  app.tui.renderNow();
  assert.equal(app.activeTab, 'start');

  term.send('\x1b');
  assert.equal(exits, 1);
});

test('scrolls on compact viewports and wraps cleanly on narrow widths', () => {
  const term = fakeTerminal(44, 16);
  const app = createKeysApp(term, { colorMode: 'truecolor' });
  app.start();

  for (const line of app.tui.getScreenLines()) {
    assert.ok(visibleWidth(line) <= 44, `line exceeded viewport width: ${visibleWidth(line)}`);
  }

  assert.equal(app.scrollView.scrollTop, 0);
  term.send('j');
  term.send('j');
  app.tui.renderNow();
  assert.equal(app.scrollView.scrollTop, 2);

  term.send('k');
  app.tui.renderNow();
  assert.equal(app.scrollView.scrollTop, 1);

  term.send('G');
  app.tui.renderNow();
  assert.ok(app.scrollView.scrollTop > 1);

  term.send('2');
  app.tui.renderNow();
  assert.equal(app.scrollView.scrollTop, 0);
  for (const line of app.tui.getScreenLines()) {
    assert.ok(visibleWidth(line) <= 44);
  }
  app.close();
});

test('fails fast when launched without an interactive terminal', () => {
  const script = fileURLToPath(new URL('../keys.mjs', import.meta.url));
  const res = spawnSync(process.execPath, [script], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /The keys pane requires an interactive terminal/);
});
