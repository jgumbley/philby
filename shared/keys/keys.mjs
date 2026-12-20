import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  ProcessTerminal,
  ScrollView,
  TuiAltScreen,
  VStack,
  getTerminalColorMode,
  isKeyRelease,
  matchesKey,
  rgbColor,
  styleText,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui';

export const PALETTE = {
  red: rgbColor(255, 69, 84),
  yellow: rgbColor(255, 212, 59),
  green: rgbColor(46, 213, 115),
  blue: rgbColor(0, 195, 227),
  ink: rgbColor(242, 245, 250),
  muted: rgbColor(134, 144, 162),
  rule: rgbColor(58, 66, 84),
  pillBg: rgbColor(36, 42, 56),
  darkFg: rgbColor(20, 24, 32),
};

const MAX_COLUMN = 74;

export const STEPS = [
  {
    id: 'navigate',
    color: 'blue',
    title: 'Move Across Frames & Panes',
    body: [
      'Philby organises work into durable frames — persistent workspaces around a shared focus — and panes, which are auxiliary tools attached to a frame.',
      'Look at the bottom bar: cyan tabs are frames (🕵️ working · 📡 idle) and purple tabs are panes (🌿 git · 🤖 subagent · 🖥️ tools).',
      'In Philby, Ctrl+Home and Ctrl+End step left and right across your frames and panes (⌘⌥← / ⌘⌥→ in Kitty). Pressing Ctrl+End past the last tab opens the + frame chooser.',
    ],
    practice: {
      prompt: 'Press Alt+End (or →) to step forward',
      done: 'Got it — Alt+End steps forward here, just like Ctrl+End across frames.',
    },
  },
  {
    id: 'back-and-forth',
    color: 'green',
    title: 'Step Back & Forth',
    body: [
      'Moving between a frame and its panes is reversible: you never lose your place in a frame when you hop over to /wiki, /git, or /listen.',
      'Use Alt+Home (or ←) here to step back a card, and Alt+End (or →) to move forward.',
    ],
    practice: {
      prompt: 'Try Alt+Home (or ←) to go back, or Alt+End (or →) to continue',
      done: 'Got it — you can move back and forth anytime.',
    },
  },
  {
    id: 'frame-model',
    color: 'yellow',
    title: 'What a Frame Holds',
    body: [
      'A frame is an activity workspace, not a codebase. As you work, three kinds of knowledge compound inside it:',
    ],
    items: [
      { key: 'Procedural', text: 'Makefile targets & scripts — deterministic tools that survive /new' },
      { key: 'Declarative', text: '/wiki & SCOPE.md — lasting notes and shared context' },
      { key: 'Historical', text: 'Conversation logs & /git commits — operator-approved baselines' },
    ],
    practice: {
      prompt: 'Press Alt+End (or →) to continue',
      done: 'Got it.',
    },
  },
  {
    id: 'prompt-live',
    color: 'red',
    title: 'Talk & Inspect Live',
    body: [
      'Inside a frame prompt, send work in plain language and steer while Philby is running:',
    ],
    items: [
      { key: 'Enter', text: 'Send prompt or run a /command' },
      { key: 'Shift+Enter', text: 'Insert a newline (Ctrl+J also works)' },
      { key: 'Ctrl+O', text: 'Toggle full tool calls and command output' },
      { key: 'Esc', text: 'Stop the active run or close an open picker' },
    ],
    interactive: 'ctrl+o',
    practice: {
      prompt: 'Press Ctrl+O to toggle the sample tool output below',
      done: 'Got it — press Alt+End (or →) to continue',
    },
  },
  {
    id: 'panes',
    color: 'blue',
    title: 'Panes Alongside Your Frame',
    body: [
      'Slash commands open panes next to your frame in the bottom bar without replacing your conversation:',
    ],
    items: [
      { key: '/wiki', text: 'Browse & edit the frame’s GraphWiki' },
      { key: '/git', text: 'Inspect diffs & commit baselines in Lazygit' },
      { key: '/listen', text: 'Transcribe speech into the frame' },
      { key: '/keys', text: 'Open this interactive guide' },
      { key: 'Ctrl+B |', text: 'Open a plain shell in the current path (- or Ctrl+T too)' },
    ],
    practice: {
      prompt: 'Press Alt+End (or →) to continue',
      done: 'Got it.',
    },
  },
  {
    id: 'lifecycle',
    color: 'green',
    title: 'Lifecycle & Safe Closing',
    body: [
      'Frames outlive individual conversations. Reset context or switch models without losing your workspace:',
    ],
    items: [
      { key: '/new', text: 'Start a fresh session (keeps files, Makefile & /wiki)' },
      { key: '/model', text: 'Switch the frame’s language model mid-project' },
      { key: '/stop', text: 'Abort the current model run' },
      { key: '/close', text: 'Close this frame (reopen later from +) · /quit closes all' },
      { key: 'Ctrl+C', text: 'Confirm before closing a frame or managed pane' },
      { key: 'Ctrl+Del', text: 'Close immediately (/listen still confirms first)' },
    ],
    practice: {
      prompt: 'Press q or Esc to return to your frame (Alt+Home to review)',
      done: 'Done.',
    },
  },
];

function columnGeometry(totalWidth) {
  const outer = totalWidth >= 6 ? Math.min(totalWidth - 4, MAX_COLUMN) : Math.max(1, totalWidth);
  const left = Math.max(0, Math.floor((totalWidth - outer) / 2));
  return { pad: ' '.repeat(left), left, colWidth: outer };
}

function makePaint(mode) {
  const paint = (text, style) => styleText(text, style, mode);
  return {
    paint,
    ink: text => paint(text, { fg: PALETTE.ink }),
    boldInk: text => paint(text, { fg: PALETTE.ink, bold: true }),
    muted: text => paint(text, { fg: PALETTE.muted }),
    accent: (name, text, bold = false) => paint(text, { fg: PALETTE[name], bold }),
    pill: (text, color = 'ink') => paint(` ${text} `, { fg: PALETTE[color], bg: PALETTE.pillBg, bold: true }),
    badge: (text, color) => paint(` ${text} `, { fg: PALETTE.darkFg, bg: PALETTE[color], bold: true }),
    stripeRule: width => {
      if (width <= 0) return '';
      const seg = Math.max(1, Math.min(4, Math.floor(width / 12)));
      const stripes = ['red', 'yellow', 'green', 'blue']
        .map(c => paint('━'.repeat(seg), { fg: PALETTE[c] }))
        .join('');
      const rest = Math.max(0, width - seg * 4);
      return stripes + paint('─'.repeat(rest), { fg: PALETTE.rule });
    },
  };
}

function highlightInline(text, p) {
  const pattern = /(\/[a-z]+|Ctrl\+[A-Za-z0-9]+|Alt\+[A-Za-z0-9]+|Shift\+Enter|⌘⌥←|⌘⌥→|SCOPE\.md|Makefile|Esc|Enter|←|→)/g;
  let out = '';
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const idx = match.index ?? 0;
    if (idx > last) out += p.ink(text.slice(last, idx));
    const tok = match[0];
    const color = tok.startsWith('/') ? 'yellow' : tok === 'SCOPE.md' || tok === 'Makefile' ? 'green' : 'blue';
    out += p.accent(color, tok, true);
    last = idx + tok.length;
  }
  if (last < text.length) out += p.ink(text.slice(last));
  return out;
}

function renderItems(items, color, colWidth, p) {
  const lines = [];
  const keyCol = Math.min(18, Math.max(12, Math.floor(colWidth * 0.28)));
  for (const item of items) {
    const pill = p.pill(item.key, color);
    const pillW = visibleWidth(pill);
    if (colWidth < 46 || pillW + 2 > keyCol) {
      lines.push(truncateToWidth(pill, colWidth));
      for (const line of wrapTextWithAnsi(highlightInline(item.text, p), Math.max(1, colWidth - 2))) {
        lines.push(`  ${line}`);
      }
      continue;
    }
    const gap = ' '.repeat(keyCol - pillW);
    const descWidth = Math.max(1, colWidth - keyCol);
    const wrapped = wrapTextWithAnsi(highlightInline(item.text, p), descWidth);
    lines.push(`${pill}${gap}${wrapped[0] ?? ''}`);
    for (let i = 1; i < wrapped.length; i += 1) {
      lines.push(`${' '.repeat(keyCol)}${wrapped[i]}`);
    }
  }
  return lines;
}

function renderStep(step, index, state, colWidth, p) {
  const lines = [''];
  const badge = p.badge(`${index + 1}/${STEPS.length}`, step.color);
  lines.push(truncateToWidth(`${badge}  ${p.accent(step.color, step.title, true)}`, colWidth));

  for (const para of step.body) {
    lines.push('');
    for (const line of wrapTextWithAnsi(highlightInline(para, p), colWidth)) {
      lines.push(line);
    }
  }

  if (step.items) {
    lines.push('');
    lines.push(...renderItems(step.items, step.color, colWidth, p));
  }

  if (step.interactive === 'ctrl+o') {
    lines.push('');
    const label = state.toolExpanded ? '▾ bash: make test (expanded)' : '▸ bash: make test (collapsed — press Ctrl+O)';
    lines.push(truncateToWidth(p.accent('yellow', label, true), colWidth));
    if (state.toolExpanded) {
      for (const sample of ['  Ran 3 tests in 0.12s', '  OK']) {
        lines.push(truncateToWidth(p.muted(sample), colWidth));
      }
    }
  }

  lines.push('');
  const completed = state.completed.has(step.id);
  const promptText = completed ? `✓ ${step.practice.done}` : `→ ${step.practice.prompt}`;
  const promptColor = completed ? 'green' : step.color;
  for (const line of wrapTextWithAnsi(p.accent(promptColor, promptText, true), colWidth)) {
    lines.push(line);
  }
  lines.push('');
  return lines;
}

export function returnToOwningFrame() {
  const frame = process.env.PHILBY_FRAME;
  if (!process.env.TMUX || !frame) return;
  const listed = spawnSync('tmux', [
    'list-panes', '-a', '-F',
    '#{session_name}\t#{window_id}\t#{pane_id}\t#{@philby_frame}\t#{@philby_agent}\t#{@philby_pane}',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (listed.status !== 0) return;
  const owner = listed.stdout
    .split('\n')
    .map(line => line.split('\t'))
    .find(cols => cols.length >= 6 && cols[0] === 'philby' && !cols[5] && cols[3] === frame && cols[4] === cols[2]);
  if (owner?.[1]) spawnSync('tmux', ['select-window', '-t', owner[1]], { stdio: 'ignore' });
}

export function createKeysApp(terminal, options = {}) {
  const mode = options.colorMode ?? getTerminalColorMode();
  const p = makePaint(mode);
  let stepIndex = Math.max(0, Math.min(STEPS.length - 1, options.initialStep ?? 0));
  const state = {
    completed: new Set(),
    toolExpanded: false,
  };
  let closed = false;

  const tui = new TuiAltScreen(terminal, false, undefined, { wheelScrollLines: 2 });

  const go = next => {
    const clamped = Math.max(0, Math.min(STEPS.length - 1, next));
    if (clamped === stepIndex) return false;
    stepIndex = clamped;
    scrollView.scrollToStart();
    tui.requestRender();
    return true;
  };

  const header = {
    invalidate() {},
    render(width) {
      const { pad, colWidth } = columnGeometry(width);
      const dots = ['red', 'yellow', 'green', 'blue'].map(c => p.accent(c, '●', true)).join(' ');
      const brand = `${dots}  ${p.boldInk('PHILBY')}`;
      const progress = STEPS.map((step, i) => {
        if (i === stepIndex) return p.accent(step.color, '●', true);
        if (state.completed.has(step.id)) return p.accent('green', '●');
        return p.muted('○');
      }).join(' ');
      const topSpacer = terminal.rows >= 18;
      const lines = topSpacer ? [''] : [];
      const brandW = visibleWidth(brand);
      const progW = visibleWidth(progress);
      if (brandW + 2 + progW <= colWidth) {
        lines.push(`${pad}${brand}${' '.repeat(colWidth - brandW - progW)}${progress}`);
      } else {
        lines.push(`${pad}${truncateToWidth(brand, colWidth)}`);
      }
      lines.push(`${pad}${p.stripeRule(colWidth)}`);
      return lines;
    },
  };

  const body = {
    invalidate() {},
    render(width) {
      const { pad, colWidth } = columnGeometry(width);
      const raw = renderStep(STEPS[stepIndex], stepIndex, state, colWidth, p);
      return raw.map(line => (line ? `${pad}${line}` : ''));
    },
  };

  const scrollView = new ScrollView(body, {
    follow: 'none',
    primary: true,
    scrollbar: 'auto',
    scrollbarTrackStyle: s => p.paint(s, { fg: PALETTE.rule }),
    scrollbarThumbStyle: s => p.paint(s, { fg: PALETTE.blue }),
  });

  const footer = {
    invalidate() {},
    render(width) {
      const { pad, colWidth } = columnGeometry(width);
      const hints = [
        `${p.accent('blue', 'Alt+Home / Alt+End', true)} ${p.muted('or')} ${p.accent('blue', '←/→', true)} ${p.muted('step')}`,
        `${p.accent('red', 'q / Esc', true)} ${p.muted('close')}`,
      ].join(p.muted('  ·  '));
      return [
        `${pad}${p.paint('─'.repeat(colWidth), { fg: PALETTE.rule })}`,
        `${pad}${truncateToWidth(hints, colWidth)}`,
      ];
    },
  };

  const layout = new VStack([
    header,
    { component: scrollView, grow: 1, shrink: 1, basis: 0 },
    footer,
  ]);
  tui.setLayoutRoot(layout);

  const close = () => {
    if (closed) return;
    closed = true;
    tui.stop({ preserveScreen: true });
    options.onExit?.();
  };

  tui.addInputListener(data => {
    if (isKeyRelease(data)) return { consume: true };
    if (matchesKey(data, 'q') || matchesKey(data, 'escape') || matchesKey(data, 'ctrl+c') || matchesKey(data, 'ctrl+d')) {
      close();
      return { consume: true };
    }
    const current = STEPS[stepIndex];
    if (current.interactive === 'ctrl+o' && matchesKey(data, 'ctrl+o')) {
      state.toolExpanded = !state.toolExpanded;
      state.completed.add(current.id);
      tui.requestRender();
      return { consume: true };
    }
    if (matchesKey(data, 'alt+end') || matchesKey(data, 'right')) {
      state.completed.add(current.id);
      if (!go(stepIndex + 1)) tui.requestRender();
      return { consume: true };
    }
    if (matchesKey(data, 'alt+home') || matchesKey(data, 'left')) {
      if (current.id === 'back-and-forth') state.completed.add(current.id);
      if (!go(stepIndex - 1)) tui.requestRender();
      return { consume: true };
    }
    if (matchesKey(data, 'down') || data === 'j') {
      tui.scrollBy(1);
      return { consume: true };
    }
    if (matchesKey(data, 'up') || data === 'k') {
      tui.scrollBy(-1);
      return { consume: true };
    }
    if (matchesKey(data, 'pagedown') || data === ' ') {
      tui.scrollBy(Math.max(1, scrollView.viewportHeight - 2));
      return { consume: true };
    }
    if (matchesKey(data, 'pageup')) {
      tui.scrollBy(-Math.max(1, scrollView.viewportHeight - 2));
      return { consume: true };
    }
    return undefined;
  });

  return {
    tui,
    scrollView,
    get stepIndex() { return stepIndex; },
    get stepId() { return STEPS[stepIndex].id; },
    get completed() { return state.completed; },
    get toolExpanded() { return state.toolExpanded; },
    start() {
      tui.start();
      tui.renderNow();
    },
    close,
  };
}

async function main() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw Error('The keys pane requires an interactive terminal');
  }
  const terminal = new ProcessTerminal();
  await new Promise(resolve => {
    const app = createKeysApp(terminal, { onExit: resolve });
    process.on('SIGTERM', () => app.close());
    process.on('SIGHUP', () => app.close());
    app.start();
  });
  await terminal.drainInput(150, 20);
  returnToOwningFrame();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message || String(error));
    process.exitCode = 1;
  });
}
