import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('shared interactive pane recipes disable logging at spawn',t=>{
  const root=mkdtempSync(join(tmpdir(),'philby-pane-recipes-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,'shared'));
  writeFileSync(join(root,'shared','Makefile'),'pane-start:\n\t@echo "$(PANE) $(TARGET) $(PANE_SOURCE) $(PANE_LOG)"\n');
  const makefile=fileURLToPath(new URL('../../../shared/Makefile',import.meta.url));
  for(const [target,expected] of [['git','git git-view'],['btop','btop btop-view'],['keys','keys keys-view'],['wiki-pane','wiki wiki-pane-view']]) {
    const output=execFileSync('make',['--no-print-directory','-f',makefile,`ROOT=${root}`,'PANE_LOG=1',target],{cwd:root,encoding:'utf8'});
    assert.equal(output.trim(),expected+' shared 0');
  }
});
