import { execFile, execFileSync, spawn } from 'node:child_process';
import { basename, join } from 'node:path';
import { createInterface, type Interface } from 'node:readline/promises';
import { promisify } from 'node:util';

export function editorDocument(source:string,target:string) {
  const prefix='edit-file-';
  if(source==='shared' && target.startsWith(prefix)) return Buffer.from(target.slice(prefix.length),'base64url').toString('utf8');
}

export function resumeEditor(pane:string) {
  return ['if-shell','-F','-t',pane,'#{@philby_editor_idle}',
    `set-option -pu -t ${pane} @philby_editor_idle ; wait-for -S philby-editor-${pane}`];
}

async function waitForEditor(pane:string,input:Interface,prompt:string) {
  execFileSync('tmux',['set-option','-p','-t',pane,'@philby_editor_idle','1']);
  const resumed=promisify(execFile)('tmux',['wait-for',`philby-editor-${pane}`]);
  const enter=input.question(prompt).then(()=>execFileSync('tmux',resumeEditor(pane)));
  await Promise.race([enter,resumed]);
  await resumed;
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
      const prompt=`\n${label} finished (${result}). Press Enter to rerun. `;
      try {
        if(file) await waitForEditor(process.env.TMUX_PANE,input,prompt);
        else await input.question(prompt);
      }
      finally {input.close();}
    }
  } finally {process.off('SIGINT',interrupt);}
}
