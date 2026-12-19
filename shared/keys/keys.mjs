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

const KEY_SECTIONS = [
  {
    title: 'WORKSPACE',
    color: 'blue',
    rows: [
      { keys: ['Ctrl+Home', 'Ctrl+End'], text: 'Switch windows (+ chooser past the last window)' },
      { keys: ['⌘⌥←', '⌘⌥→'], text: 'Switch windows in Kitty on macOS' },
      { keys: ['Ctrl+B', '| / - / ^T'], text: 'Open a shell window in the current path' },
      { keys: ['Ctrl+C'], text: 'Confirm closing the active frame or pane' },
      { keys: ['Ctrl+Del'], text: 'Close the active window (listen confirms first)' },
      { keys: ['Mouse'], text: 'Click status bar tabs to switch · wheel to scroll' },
    ],
  },
  {
    title: 'PROMPT',
    color: 'red',
    rows: [
      { keys: ['Enter'], text: 'Send prompt or run a /command' },
      { keys: ['Shift+Enter', 'Ctrl+J'], text: 'Insert a newline in the prompt' },
      { keys: ['Esc'], text: 'Stop the active run or close an open picker' },
      { keys: ['Ctrl+O'], text: 'Toggle full tool calls and command output' },
      { keys: ['Ctrl+U / K / W'], text: 'Clear line start, line end, or previous word' },
    ],
  },
  {
    title: 'COMMANDS',
    color: 'yellow',
    rows: [
      { keys: ['/keys'], text: 'Open this keys & getting started guide' },
      { keys: ['/git'], text: 'Inspect diffs & commit changes in Lazygit' },
      { keys: ['/wiki'], text: 'Browse & edit the frame’s GraphWiki' },
      { keys: ['/listen'], text: 'Transcribe speech into the frame' },
      { keys: ['/model'], text: 'Search & switch the frame’s language model' },
      { keys: ['/new'], text: 'Start a fresh session (keeps files, tools & wiki)' },
      { keys: ['/stop'], text: 'Abort the current model run' },
      { keys: ['/close', '/quit'], text: 'Close this frame · quit all Philby frames' },
    ],
  },
  {
    title: 'PANES',
    color: 'green',
    rows: [
      { keys: ['+ Chooser'], text: '↑/↓ select · Tab sort · Enter open · Esc cancel' },
      { keys: ['/wiki'], text: '↑/↓/Tab links · Enter open · w j b · e edit · q' },
      { keys: ['/listen'], text: 'Speak to record · Enter finalizes transcript' },
      { keys: ['Confirm'], text: '←/→ or y/n choose · Enter confirm · Esc cancel' },
    ],
  },
];

const TUTORIAL_STEPS = [
  {
    badge: '1',
    color: 'red',
    title: 'Frame Your Focus',
    body: 'Open or create a frame from + (run make in the checkout, or press Ctrl+End past the last window). Describe your goal in plain language or refine SCOPE.md so every session begins with sharp context.',
  },
  {
    badge: '2',
    color: 'yellow',
    title: 'Talk & Steer Live',
    body: 'Press Enter to send a task and Shift+Enter for multi-line prompts. Send follow-ups while Philby is working, press Ctrl+O to inspect tool runs, or hit Esc anytime to stop and redirect.',
  },
  {
    badge: '3',
    color: 'blue',
    title: 'Move Across Windows',
    body: 'Hop between your frame and panes with Ctrl+Home / Ctrl+End (⌘⌥← / ⌘⌥→ in Kitty) or click tabs in the bottom bar. Launch /git, /wiki, /listen, or open a shell with Ctrl+B Ctrl+T.',
  },
  {
    badge: '4',
    color: 'green',
    title: 'Compound Capabilities',
    body: 'When work repeats or hits a missing tool, ask Philby to add a Makefile target (procedural), publish lasting notes to /wiki (declarative), and review & commit diffs in /git (historical).',
  },
  {
    badge: '5',
    color: 'yellow',
    title: 'Reset Context, Keep Progress',
    body: 'Run /new for a clean session or /model to switch language models mid-project. Close a frame with /close and reopen it later right where you left off.',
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
    accent: (color, text, bold = false) => paint(text, { fg: PALETTE[color], bold }),
    keycap: (text, color) => paint(` ${text} `, { fg: color ? PALETTE[color] : PALETTE.ink, bg: PALETTE.pillBg, bold: true }),
    badge: (text, color) => paint(` ${text} `, { fg: PALETTE.darkFg, bg: PALETTE[color], bold: true }),
    tab: (text, active, color) => active
      ? paint(` ${text} `, { fg: PALETTE.darkFg, bg: PALETTE[color], bold: true })
      : paint(` ${text} `, { fg: PALETTE.muted, bg: PALETTE.pillBg }),
    stripeRule: width => {
      const unit = Math.max(1, Math.min(3, Math.floor(width / 6)));
      const stripe = ['red', 'yellow', 'green', 'blue']
        .map(c => paint('━'.repeat(unit), { fg: PALETTE[c] }))
        .join('');
      const used = unit * 4;
      const tail = width > used ? paint('─'.repeat(width - used), { fg: PALETTE.rule }) : '';
      return truncateToWidth(stripe + tail, width, '');
    },
    hairline: width => paint('─'.repeat(Math.max(1, width)), { fg: PALETTE.rule }),
  };
}

function renderKeyRows(section, colWidth, p) {
  const lines = ['', `${p.accent(section.color, '●', true)} ${p.accent(section.color, section.title, true)}`];
  const prepared = section.rows.map(row => {
    const caps = row.keys.map(k => p.keycap(k, section.color === 'yellow' ? 'yellow' : undefined)).join(' ');
    return { caps, capsWidth: visibleWidth(caps), text: row.text };
  });
  const keyCol = 24;
  const sideBySide = colWidth >= keyCol + 18;
  for (const row of prepared) {
    if (!sideBySide || row.capsWidth >= colWidth - 8) {
      lines.push(truncateToWidth(row.caps, colWidth));
      for (const wrapped of wrapTextWithAnsi(p.muted(row.text), Math.max(1, colWidth - 2))) {
        lines.push(`  ${wrapped}`);
      }
      continue;
    }
    const descWidth = Math.max(1, colWidth - keyCol);
    const wrapped = wrapTextWithAnsi(p.ink(row.text), descWidth);
    const gap = ' '.repeat(Math.max(2, keyCol - row.capsWidth));
    lines.push(`${row.caps}${gap}${wrapped[0] ?? ''}`);
    const indent = ' '.repeat(keyCol);
    for (let i = 1; i < wrapped.length; i++) lines.push(`${indent}${wrapped[i]}`);
  }
  return lines;
}

function highlightInline(text, p) {
  const tokens = /(\/[a-z]+|Ctrl\+[A-Za-z]+|Shift\+Enter|\bEnter\b|\bEsc\b|⌘⌥[←→]|SCOPE\.md|Makefile|(?<=\s)\+(?=[\s)]))/g;
  let out = '';
  let last = 0;
  for (const match of text.matchAll(tokens)) {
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

function renderTutorial(colWidth, p) {
  const lines = [''];
  const intro = 'Philby organises work into durable frames — focused workspaces where conversations, tools, and knowledge compound over time.';
  for (const line of wrapTextWithAnsi(p.muted(intro), colWidth)) lines.push(line);
  for (const step of TUTORIAL_STEPS) {
    lines.push('');
    const badge = p.badge(step.badge, step.color);
    const heading = `${badge}  ${p.accent(step.color, step.title, true)}`;
    lines.push(truncateToWidth(heading, colWidth));
    const indentWidth = colWidth >= 28 ? 5 : 2;
    const indent = ' '.repeat(indentWidth);
    const bodyWidth = Math.max(1, colWidth - indentWidth);
    for (const wrapped of wrapTextWithAnsi(highlightInline(step.body, p), bodyWidth)) {
      lines.push(`${indent}${wrapped}`);
    }
  }
  lines.push('');
  return lines;
}

function renderKeys(colWidth, p) {
  const lines = [];
  for (const section of KEY_SECTIONS) lines.push(...renderKeyRows(section, colWidth, p));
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
  let activeTab = options.initialTab === 'start' ? 'start' : 'keys';
  let tabHit = { row: 0, keys: [0, 0], start: [0, 0] };
  let closed = false;

  const tui = new TuiAltScreen(terminal, false, undefined, { wheelScrollLines: 2 });

  const setTab = next => {
    if (activeTab === next) return;
    activeTab = next;
    scrollView.scrollToStart();
    tui.requestRender();
  };

  const header = {
    invalidate() {},
    handleMouse(event) {
      if ((event.type !== 'press' && event.type !== 'click') || event.button !== 'left') return undefined;
      if (event.y !== tabHit.row) return undefined;
      if (event.x >= tabHit.keys[0] && event.x < tabHit.keys[1]) {
        setTab('keys');
        return { handled: true, render: true };
      }
      if (event.x >= tabHit.start[0] && event.x < tabHit.start[1]) {
        setTab('start');
        return { handled: true, render: true };
      }
      return undefined;
    },
    render(width) {
      const { pad, left, colWidth } = columnGeometry(width);
      const dots = ['red', 'yellow', 'green', 'blue'].map(c => p.accent(c, '●', true)).join(' ');
      const brand = `${dots}  ${p.boldInk('PHILBY')}`;
      const startLabel = colWidth >= 56 ? '2 · Getting Started' : '2 · Start';
      const keysTab = p.tab('1 · Keys', activeTab === 'keys', 'red');
      const startTab = p.tab(startLabel, activeTab === 'start', 'green');
      const tabsPlainKeys = visibleWidth(keysTab);
      const tabsPlainStart = visibleWidth(startTab);
      const tabsJoined = `${keysTab} ${startTab}`;
      const tabsWidth = tabsPlainKeys + 1 + tabsPlainStart;
      const brandWidth = visibleWidth(brand);
      const topSpacer = terminal.rows >= 18;
      const lines = topSpacer ? [''] : [];

      if (brandWidth + 2 + tabsWidth <= colWidth) {
        const middle = ' '.repeat(colWidth - brandWidth - tabsWidth);
        const tabsStart = left + brandWidth + middle.length;
        tabHit = {
          row: topSpacer ? 1 : 0,
          keys: [tabsStart, tabsStart + tabsPlainKeys],
          start: [tabsStart + tabsPlainKeys + 1, tabsStart + tabsWidth],
        };
        lines.push(`${pad}${brand}${middle}${tabsJoined}`);
      } else {
        tabHit = {
          row: topSpacer ? 2 : 1,
          keys: [left, left + tabsPlainKeys],
          start: [left + tabsPlainKeys + 1, left + tabsWidth],
        };
        lines.push(`${pad}${truncateToWidth(brand, colWidth)}`);
        lines.push(`${pad}${truncateToWidth(tabsJoined, colWidth)}`);
      }
      lines.push(`${pad}${p.stripeRule(colWidth)}`);
      return lines;
    },
  };

  const body = {
    invalidate() {},
    render(width) {
      const { pad, colWidth } = columnGeometry(width);
      const raw = activeTab === 'keys' ? renderKeys(colWidth, p) : renderTutorial(colWidth, p);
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
      const sep = p.muted('  ·  ');
      const hints = [
        `${p.accent('yellow', 'Tab', true)}${p.muted(' / ')}${p.accent('yellow', '← →', true)} ${p.muted('view')}`,
        `${p.accent('blue', '↑ ↓', true)}${p.muted(' / ')}${p.accent('blue', 'j k', true)} ${p.muted('scroll')}`,
        `${p.accent('red', '1', true)} ${p.muted('keys')}  ${p.accent('green', '2', true)} ${p.muted('start')}`,
        `${p.accent('red', 'q', true)}${p.muted(' / ')}${p.accent('red', 'Esc', true)} ${p.muted('close')}`,
      ].join(sep);
      return [
        `${pad}${p.hairline(colWidth)}`,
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
    if (tui.isOverlayFocused()) return undefined;
    if (isKeyRelease(data)) return { consume: true };
    if (data === 'q' || data === 'Q' || matchesKey(data, 'escape') || matchesKey(data, 'ctrl+c') || matchesKey(data, 'ctrl+d')) {
      close();
      return { consume: true };
    }
    if (data === '1') {
      setTab('keys');
      return { consume: true };
    }
    if (data === '2') {
      setTab('start');
      return { consume: true };
    }
    if (matchesKey(data, 'tab') || matchesKey(data, 'shift+tab') || matchesKey(data, 'left') || matchesKey(data, 'right') || data === 'h' || data === 'l') {
      setTab(activeTab === 'keys' ? 'start' : 'keys');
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
    if (data === ' ') {
      tui.scrollBy(Math.max(1, scrollView.viewportHeight - 4));
      return { consume: true };
    }
    if (matchesKey(data, 'home') || data === 'g') {
      tui.scrollToTop();
      return { consume: true };
    }
    if (matchesKey(data, 'end') || data === 'G') {
      tui.scrollToBottom();
      return { consume: true };
    }
    return undefined;
  });

  return {
    tui,
    scrollView,
    get activeTab() { return activeTab; },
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
