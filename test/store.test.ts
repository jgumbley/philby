import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('a new frame owns an uncommitted local repository and preserves its ignore file on reopen',async t=>{
  const root=mkdtempSync(join(tmpdir(),'philby-store-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  process.env.PHILBY_ROOT=root;
  process.env.PHILBY_FRAMES_DIR=join(root,'frames');
  cpSync(new URL('../../.env.schema',import.meta.url),join(root,'.env.schema'));
  cpSync(new URL('../../shared/frame',import.meta.url),join(root,'shared','frame'),{recursive:true});
  const {prepare}=await import('../src/store.js');
  const {tools}=prepare('frame-git');
  const git=(...args:string[])=>execFileSync('git',args,{cwd:tools,encoding:'utf8'}).trimEnd();
  assert.equal(git('rev-parse','--show-prefix'),'');
  assert.equal(git('for-each-ref'),'');
  assert.equal(git('remote'),'');
  assert.equal(git('ls-files'),'');
  assert.equal(git('check-ignore','.state/durable.sqlite','panes/git/out.log','.env','transcripts/call.txt','SCOPE.md','wiki/pages/index.md','Makefile'),'.state/durable.sqlite\npanes/git/out.log\n.env\ntranscripts/call.txt');
  writeFileSync(join(tools,'.gitignore'),'operator-rule\n');
  prepare('frame-git');
  assert.equal(readFileSync(join(tools,'.gitignore'),'utf8'),'operator-rule\n');
});
