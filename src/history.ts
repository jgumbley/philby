import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Message, TextContent, ImageContent } from '@earendil-works/pi-ai';
import type { EntryRecord } from '@earendil-works/pi-durable';

function clip(text: string, max: number) {
  const value = text.trim();
  return value.length > max ? `${value.slice(0, max)}… (+${value.length - max} chars)` : value;
}

function textOf(content: string | (TextContent | ImageContent)[]) {
  if (typeof content === 'string') return content.trim();
  return content.map(part => part.type === 'text' ? part.text : `[${part.type}]`).join('\n').trim();
}

function header(id: number, label: string, timestamp?: number) {
  const time = typeof timestamp === 'number' && Number.isFinite(timestamp)
    ? new Date(timestamp).toISOString().slice(0, 16).replace('T', ' ')
    : '';
  return time ? `[#${id} ${time} ${label}]` : `[#${id} ${label}]`;
}

export function renderHistory(database: string): string {
  if (!existsSync(database)) throw Error(`History database not found: ${database}`);
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const root = db.prepare('SELECT id FROM conversations WHERE owner_conversation_id IS NULL ORDER BY id ASC LIMIT 1').get() as { id: number } | undefined;
    if (!root) return '';
    const rows = db.prepare('SELECT record FROM entries WHERE conversation_id = ? ORDER BY id ASC').all(root.id) as { record: string }[];
    const blocks: string[] = [];
    let session = 0;
    const ensureSession = () => {
      if (session === 0) {
        session = 1;
        blocks.push('--- session 1 ---');
      }
    };
    for (const row of rows) {
      const entry = JSON.parse(row.record) as EntryRecord;
      if (entry.kind === 'pi.system') continue;
      if (entry.kind === 'pi.reset') {
        session += 1;
        blocks.push(`--- session ${session} (reset #${entry.id}) ---`);
        for (const message of entry.model || []) {
          if (message.role !== 'user') continue;
          const body = textOf(message.content);
          if (body) blocks.push(`${header(entry.id, 'handoff', message.timestamp)}\n${body}`);
        }
        continue;
      }
      for (const message of (entry.model || []) as Message[]) {
        if (message.role === 'system') continue;
        ensureSession();
        if (message.role === 'user') {
          const label = entry.kind === 'pi.compaction' ? 'compaction' : entry.kind === 'philby.command' ? 'command' : 'user';
          const body = textOf(message.content);
          blocks.push(body ? `${header(entry.id, label, message.timestamp)}\n${body}` : header(entry.id, label, message.timestamp));
        } else if (message.role === 'assistant') {
          const lines: string[] = [];
          for (const part of message.content) {
            if (part.type === 'text' && part.text.trim()) lines.push(part.text.trim());
            else if (part.type === 'toolCall') lines.push(`> ${part.name} ${clip(JSON.stringify(part.arguments), 200)}`);
          }
          if (message.errorMessage) lines.push(`! ${message.errorMessage}`);
          if (lines.length) blocks.push(`${header(entry.id, 'assistant', message.timestamp)}\n${lines.join('\n')}`);
        } else if (message.role === 'toolResult') {
          const label = `tool:${message.toolName}${message.isError ? ' error' : ''}`;
          const body = clip(textOf(message.content).replace(/\s+/g, ' '), 400);
          blocks.push(body ? `${header(entry.id, label, message.timestamp)} ${body}` : header(entry.id, label, message.timestamp));
        }
      }
    }
    return blocks.length ? `${blocks.join('\n\n')}\n` : '';
  } finally {
    db.close();
  }
}

async function main() {
  process.stdout.on('error', error => {
    if ((error as NodeJS.ErrnoException).code === 'EPIPE') process.exit(0);
    throw error;
  });
  const id = process.env.id || process.env.PHILBY_FRAME;
  if (!id) throw Error('Run history from a frame or supply id=<frame>');
  const { paths } = await import('./store.js');
  process.stdout.write(renderHistory(join(paths(id).state, 'durable.sqlite')));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(String(error));
    process.exitCode = 1;
  });
}
