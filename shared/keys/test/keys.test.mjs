import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import { PALETTE, STEPS, createKeysApp } from '../keys.mjs';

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

test('starts with Alt+End navigation prompt without a top nav bar or window terminology', () => {
  const term = fakeTerminal(90, 42);
  let exited = false;
  const app = createKeysApp(term, { colorMode: 'truecolor', onExit: () => { exited = true; } });
  app.start();
  app.tui.renderNow();

  const raw = app.tui.getScreenLines().join('\n');
  for (const key of ['red', 'yellow', 'green', 'blue']) {
    const { r, g, b } = PALETTE[key];
    assert.ok(raw.includes(`38;2;${r};${g};${b}`) || raw.includes(`48;2;${r};${g};${b}`), `expected ${key} RGB sequence`);
  }

  const text = plainScreen(app);
  assert.match(text, /PHILBY/);
  assert.match(text, /Press Alt\+End/);
  assert.match(text, /frames/);
  assert.match(text, /panes/);
  assert.doesNotMatch(text, /1 · Keys/);
  assert.doesNotMatch(text, /2 · Getting Started/);
  assert.doesNotMatch(text, /\bwindows\b/i);

  assert.equal(exited, false);
  term.send('q');
  assert.equal(exited, true);
});

test('steps through tutorial with Alt+End, Alt+Home, arrows, and interactive Ctrl+O', () => {
  const term = fakeTerminal(88, 38);
  let exits = 0;
  const app = createKeysApp(term, { colorMode: 'truecolor', onExit: () => { exits += 1; } });
  app.start();

  assert.equal(app.stepIndex, 0);
  term.send('\x1b[1;3F');
  app.tui.renderNow();
  assert.equal(app.stepIndex, 1);
  assert.ok(app.completed.has('navigate'));

  term.send('\x1b[1;3H');
  app.tui.renderNow();
  assert.equal(app.stepIndex, 0);
  assert.ok(app.completed.has('back-and-forth'));

  term.send('\x1b[C');
  term.send('\x1b[C');
  term.send('\x1b[C');
  app.tui.renderNow();
  assert.equal(app.stepId, 'prompt-live');
  assert.equal(app.toolExpanded, false);

  term.send('\x0f');
  app.tui.renderNow();
  assert.equal(app.toolExpanded, true);
  assert.ok(app.completed.has('prompt-live'));
  assert.match(plainScreen(app), /Ran 3 tests/);

  term.send('\x1b[1;3F');
  term.send('\x1b[1;3F');
  app.tui.renderNow();
  assert.equal(app.stepIndex, STEPS.length - 1);
  assert.match(plainScreen(app), /\/new/);
  assert.match(plainScreen(app), /\/close/);

  term.send('\x1b');
  assert.equal(exits, 1);
});

test('scrolls on compact viewports and wraps cleanly on narrow widths', () => {
  const term = fakeTerminal(44, 12);
  const app = createKeysApp(term, { colorMode: 'truecolor' });
  app.start();
  app.tui.renderNow();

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

  term.send('\x1b[1;3F');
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
