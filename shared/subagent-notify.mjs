import { lstatSync, realpathSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, relative, resolve, sep } from 'node:path';

function send(socketPath, content) {
  return new Promise((resolveDone) => {
    const socket = createConnection(socketPath);
    socket.setTimeout(5000, () => {
      socket.destroy();
      resolveDone();
    });
    socket.on('connect', () => {
      socket.write(JSON.stringify({ op: 'input', content }) + '\n');
    });
    socket.on('data', () => {
      socket.end();
      resolveDone();
    });
    socket.on('error', () => resolveDone());
    socket.on('end', () => resolveDone());
  });
}

function absolutePath(path) {
  return resolve(path.replace(/^@/, '').replace(/^~(?=\/|$)/, () => homedir()));
}

function canonicalPath(path) {
  const missing = [];
  while (!lstatSync(path, { throwIfNoEntry: false })) {
    missing.unshift(basename(path));
    path = dirname(path);
  }
  return resolve(realpathSync(path), ...missing);
}

function parseScopes(raw) {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => canonicalPath(absolutePath(s)));
}

function withinScope(targetPath, scopes, report) {
  try {
    const path = absolutePath(targetPath);
    const full = canonicalPath(path);
    if (report && path === report && full === resolve(canonicalPath(dirname(report)), basename(report))) {
      return true;
    }
    return scopes.some((root) => {
      const rel = relative(root, full);
      return rel !== '..' && !rel.startsWith(`..${sep}`);
    });
  } catch {
    return false;
  }
}

export default function (pi) {
  const scopes = parseScopes(process.env.PHILBY_SUBAGENT_SCOPE);
  const verifyCmd = (process.env.PHILBY_SUBAGENT_VERIFY || '').trim();
  const {
    PHILBY_SUBAGENT_NAME: name,
    PHILBY_SUBAGENT_ROLE: role,
    PHILBY_FRAME: frame,
    PHILBY_ROOT: root,
    TMUX_PANE: pane,
  } = process.env;
  const renderWorker = frame && role === 'worker' &&
    /^render-\d{8}-\d{6}$/.test(name) && verifyCmd === `make render-check RUN=tmp/${name}`;
  const report = process.env.PHILBY_SUBAGENT_REPORT;
  const reportPath = report && absolutePath(report);
  const pending = new Map();
  const touched = new Set();
  let verifyStatus = '';
  let active = false;
  let stopping = false;

  if (renderWorker) {
    pi.on('agent_start', (_event, ctx) => {
      active = true;
      renderWidget(ctx);
    });
  }

  function renderWidget(ctx) {
    if (!ctx?.hasUI || !ctx.ui?.setWidget) return;
    const lines = active ? ['⚡'] : [];
    if (touched.size > 0) {
      const list = [...touched].slice(-5).join(', ');
      lines.push(`touched (${touched.size}): ${list}`);
    }
    if (verifyStatus) {
      lines.push(`verify: ${verifyStatus}`);
    }
    ctx.ui.setWidget('philby-subagent', lines.length > 0 ? lines : undefined);
  }

  pi.on('tool_call', async (event) => {
    if (scopes.length === 0) return;
    if (event.toolName !== 'edit' && event.toolName !== 'write') return;
    const path = event.input?.path;
    if (typeof path !== 'string' || !path.trim()) return;
    if (!withinScope(path, scopes, reportPath)) {
      return {
        block: true,
        reason: `Path outside SCOPE (${process.env.PHILBY_SUBAGENT_SCOPE}): ${path}`,
      };
    }
  });

  pi.on('tool_execution_start', (event) => {
    pending.set(event.toolCallId, event.args);
  });

  pi.on('tool_execution_end', async (event, ctx) => {
    const args = pending.get(event.toolCallId);
    pending.delete(event.toolCallId);
    let changed = false;
    if (!event.isError && (event.toolName === 'edit' || event.toolName === 'write')) {
      const path = args?.path;
      if (typeof path === 'string' && path.trim()) {
        const rel = relative(process.cwd(), absolutePath(path)) || path;
        touched.add(rel);
        changed = true;
      }
    } else if (event.toolName === 'bash') {
      const cmd = typeof args?.command === 'string' ? args.command.trim() : '';
      if (verifyCmd && cmd === verifyCmd) {
        verifyStatus = event.isError ? 'FAIL' : 'PASS';
        changed = true;
      }
    }
    if (changed) renderWidget(ctx);
  });

  pi.on('agent_settled', async (event, ctx) => {
    if (stopping || !name || !role) return;
    const socketPath = process.env.PHILBY_NOTIFY_SOCKET;
    const stop = renderWorker && root && /^%\d+$/.test(pane);
    stopping = stop;
    if (active) {
      active = false;
      renderWidget(ctx);
    }
    const status = event?.aborted ? 'aborted' : 'finished';
    const target =
      process.env.PHILBY_SUBAGENT_REPORT ||
      process.env.PHILBY_SUBAGENT_SESSION ||
      '';
    const content = target
      ? `Subagent ${name} (${role}) ${status}. Output: ${target}`
      : `Subagent ${name} (${role}) ${status}.`;
    try {
      if (socketPath) await send(socketPath, content);
    } finally {
      if (stop) {
        const result = await pi.exec('make', [
          '--no-print-directory', '-f', `${root}/shared/Makefile`, 'subagent-stop',
          `id=${frame}`, `PANE=${pane}`,
        ]);
        if (result.code !== 0) throw new Error(`subagent-stop failed: ${result.stderr}`);
      }
    }
  });
}
