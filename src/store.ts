import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { mkdirSync, existsSync, writeFileSync, mkdtempSync, cpSync, renameSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { root } from './config.js';

export { root };
if(process.env.PHILBY_HOME) throw Error('PHILBY_HOME is no longer supported; use PHILBY_FRAMES_DIR for complete frame directories');
if(process.env.PHILBY_PANES_DIR) throw Error('PHILBY_PANES_DIR was renamed to PHILBY_FRAMES_DIR; migrate the directory with env -u PHILBY_PANES_DIR INPUT=old-directory node dist/src/cli.js migrate');
export const framesRoot = resolve(process.env.PHILBY_FRAMES_DIR || join(root,'frames'));
export const shortHash = (value: string, length = 16) => createHash('sha256').update(value).digest('hex').slice(0, length);
export const runtimeDir = join(tmpdir(), `philby-${process.getuid!()}-${shortHash(framesRoot)}`);
export const runtimeSocket = (key: string, prefix = '') => join(runtimeDir, `${prefix}${shortHash(key)}.sock`);
export function validateFrameId(value: string) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(value) || value.length > 64) throw Error('Frame ID must be 1–64 lowercase letters, digits or hyphens, beginning with a letter or digit');
  return value;
}
export function paths(id: string) {
  validateFrameId(id);
  if(existsSync(join(root,'.philby','frames',id))) throw Error(`Frame ${id} has unsupported legacy state; migrate it with a prior Philby version before opening`);
  if(existsSync(join(root,'.philby','panes',id))) throw Error(`Frame ${id} has unsupported legacy state; migrate it with a prior Philby version before opening`);
  if(!process.env.PHILBY_FRAMES_DIR && existsSync(join(root,'panes'))) throw Error('Legacy panes/ directory exists; run node dist/src/cli.js migrate before opening frames');
  const tools = join(framesRoot, id);
  const state = join(tools, '.state');
  const socketDir = runtimeDir;
  return { state, tools, socketDir, socket: runtimeSocket(id) };
}
export function lastUsed(id: string) {
  const {state}=paths(id);
  return Math.max(...['last-used','durable.sqlite','durable.sqlite-wal'].map(file=>
    statSync(join(state,file),{throwIfNoEntry:false})?.mtimeMs ?? 0
  ));
}
export function markUsed(id: string) {
  writeFileSync(join(paths(id).state,'last-used'),'',{mode:0o600});
}
export function prepare(id: string) {
  const p = paths(id);
  if(!existsSync(p.tools)) {
    mkdirSync(framesRoot,{recursive:true});
    const staging=mkdtempSync(join(framesRoot,'.creating-'));
    try {
      cpSync(join(root,'shared','frame'),staging,{recursive:true});
      execFileSync('git',['--git-dir=.git','init','--quiet'],{cwd:staging});
      renameSync(staging,p.tools);
    } finally {rmSync(staging,{recursive:true,force:true});}
  }
  mkdirSync(p.state, { recursive: true, mode: 0o700 });
  mkdirSync(p.socketDir, { recursive: true, mode: 0o700 });
  return p;
}
export function lock(id: string) {
  const db = new DatabaseSync(join(paths(id).state, 'lock.sqlite'));
  try { db.exec('BEGIN EXCLUSIVE'); } catch (error) { db.close(); if((error as {errcode:number}).errcode===5) throw Error(`Frame ${id} is already running`); throw error; }
  return () => db.close();
}
export function locked(id: string) {
  const path=join(paths(id).state,'lock.sqlite');
  if(!existsSync(path)) return false;
  const db=new DatabaseSync(path);
  try {db.exec('BEGIN EXCLUSIVE');return false;}catch(error){if((error as {errcode:number}).errcode===5)return true;throw error;}finally{db.close();}
}
