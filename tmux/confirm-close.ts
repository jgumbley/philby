import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const panesBin = join(fileURLToPath(new URL('../..', import.meta.url)), 'target', 'release', 'panes');

export async function confirm(title: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw Error('Confirmation requires a terminal');
  return await new Promise<boolean>((resolve, reject) => {
    const child = spawn(panesBin, ['confirm', title], { stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', code => resolve(code === 0));
  });
}

export function confirmClose(kind: 'frame' | 'pane', name: string): Promise<boolean> {
  return confirm(kind === 'frame' ? `Kill frame ${name} and its panes?` : `Kill pane ${name}?`);
}
