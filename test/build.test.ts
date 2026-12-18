import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

test('Rust source changes invalidate only the owning release binary',t=>{
  const root=mkdtempSync(join(tmpdir(),'philby-build-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  for(const file of ['Makefile','shared/platform.mk','shared/clipboard.mk']) {
    cpSync(new URL(`../../${file}`,import.meta.url),join(root,file));
  }
  const sources={graphwiki:'shared/graphwiki/src/viewer/editor.rs',panes:'tmux/src/main.rs'};
  for(const file of ['Cargo.toml','Cargo.lock','shared/graphwiki/Cargo.toml','tmux/Cargo.toml',
    ...Object.values(sources),'target/release/graphwiki','target/release/panes']) {
    mkdirSync(dirname(join(root,file)),{recursive:true});
    writeFileSync(join(root,file),'');
  }
  for(const [owner,source] of Object.entries(sources)) {
    for(const binary of Object.keys(sources)) {
      const result=spawnSync('make',['-sn','MAKE=echo','-W',source,`target/release/${binary}`],
        {cwd:root,env:{PATH:process.env.PATH},encoding:'utf8'});
      assert.equal(result.status,0,result.stderr);
      assert.equal(result.stdout.includes('rust-build'),owner===binary,`${source} → ${binary}`);
    }
  }
});
