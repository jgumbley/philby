import { spawn } from 'node:child_process';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline/promises';

export function editorDocument(source:string,target:string) {
  const prefix='edit-file-';
  if(source==='shared' && target.startsWith(prefix)) return Buffer.from(target.slice(prefix.length),'base64url').toString('utf8');
}

export async function runPane(id:string,name:string,target:string,source:string,onSpawn:()=>void) {
  if(!process.stdin.isTTY || !process.env.TMUX_PANE || process.env.PHILBY_FRAME!==id || !process.env.PHILBY_ROOT) throw Error('Pane requires its owning frame and a tmux terminal');
  const args=['--no-print-directory',...(source==='shared'?['-f',join(process.env.PHILBY_ROOT,'shared','panes','Makefile')]:[]),'--',target];
  const file=editorDocument(source,target);
  const label=file?basename(file):`${name}: ${target}`;
  const interrupt=()=>{};
  process.on('SIGINT',interrupt);
  let started=false;
  try {
    for(;;) {
      const result=await new Promise<string>((resolve,reject)=>{
        const command=spawn('make',args,{stdio:'inherit'});
        command.once('error',reject);
        command.once('spawn',()=>{
          if(!started) {onSpawn();started=true;}
        });
        command.once('exit',(code,signal)=>resolve(signal?`signal ${signal}`:`exit code ${code}`));
      });
      if(source==='shared' && target==='transcribe-record') {
        if(result!=='exit code 0') throw Error(`Recorder finished (${result})`);
        return;
      }
      const input=createInterface({input:process.stdin,output:process.stdout});
      try {await input.question(`\n${label} finished (${result}). Press Enter to rerun. `);}
      finally {input.close();}
    }
  } finally {process.off('SIGINT',interrupt);}
}
