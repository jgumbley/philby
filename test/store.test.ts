import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('prepare scaffolds a frame without initializing git and baseline ignore rules protect private state',async t=>{
  const root=mkdtempSync(join(tmpdir(),'philby-store-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  process.env.PHILBY_ROOT=root;
  process.env.PHILBY_FRAMES_DIR=join(root,'frames');
  cpSync(new URL('../../.env.schema',import.meta.url),join(root,'.env.schema'));
  cpSync(new URL('../../shared/frame',import.meta.url),join(root,'shared','frame'),{recursive:true});
  const {prepare}=await import('../src/store.js');
  const {tools}=prepare('frame-git');
  assert.equal(existsSync(join(tools,'.git')),false);
  execFileSync('git',['--git-dir=.git','init','--quiet'],{cwd:tools});
  const git=(...args:string[])=>execFileSync('git',args,{cwd:tools,encoding:'utf8'}).trimEnd();
  const ignored=[
    '.state/durable.sqlite',
    'panes/git/out.log',
    '.env',
    'transcripts/call.txt',
    '.DS_Store',
    'cache.sqlite',
    'cache.sqlite-wal',
    'local.db',
    'secret.key',
    'cert.pem',
  ];
  const tracked=[
    'SCOPE.md',
    'Makefile',
    '.env.schema',
    'wiki/pages/index.md',
    'wiki/.drafts/change-1/pages/index.md',
    'clip.wav',
  ];
  assert.equal(git('check-ignore',...ignored,...tracked),ignored.join('\n'));
  writeFileSync(join(tools,'.gitignore'),'operator-rule\n');
  prepare('frame-git');
  assert.equal(readFileSync(join(tools,'.gitignore'),'utf8'),'operator-rule\n');
});
