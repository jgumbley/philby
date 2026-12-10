import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const panesBin = join(fileURLToPath(new URL('../..', import.meta.url)), 'target', 'release', 'panes');

export function renderHistory(database: string): string {
  return execFileSync(panesBin, ['history', database], { encoding: 'utf8' });
}
