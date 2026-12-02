import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

async function main() {
  if(process.argv[2]==='nvim') {
    if(!process.stdin.isTTY || !process.stdout.isTTY) throw Error('Run the shared edit target with FILE=<path> to open an editor pane');
    const file=Buffer.from(process.env.EDIT_PATH!, 'base64url').toString('utf8');
    const editor=spawnSync('nvim',['--',file],{stdio:'inherit'});
    if(editor.error) throw editor.error;
    if(editor.signal) throw Error(`nvim exited on ${editor.signal}`);
    process.exitCode=editor.status;
    return;
  }
  const id=process.env.id || process.env.PHILBY_FRAME;
  if(!id) throw Error('Run edit from a frame or supply id=<frame>');
  if(!process.env.FILE) throw Error('Supply FILE=<path>');
  const {paths}=await import('./store.js');
  const {request}=await import('./ipc.js');
  const {showEditorPane}=await import('../tmux/index.js');
  const path=resolve(paths(id).tools,process.env.FILE);
  const stat=statSync(path,{throwIfNoEntry:false});
  if(stat && !stat.isFile()) throw Error(`Expected a file: ${path}`);
  const file=stat ? realpathSync(path) : join(realpathSync(dirname(path)),basename(path));
  const label=basename(file).toLowerCase().replace(/[^a-z0-9]+/g,'-').slice(0,46).replace(/^-|-$/g,'') || 'file';
  const hash=createHash('sha256').update(file).digest('hex').slice(0,12);
  const target='edit-file-'+Buffer.from(file).toString('base64url');
  const pane=await request(id,{op:'pane-start',name:`edit-${label}-${hash}`,source:'shared',target});
  const name=basename(file);
  showEditorPane(pane.pane,name);
  console.log(JSON.stringify({name,file,pane:pane.pane,started:pane.started},null,2));
}

main().catch(error=>{console.error(String(error));process.exitCode=1;});
