import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { framesRoot, validateFrameId, locked, paths } from './store.js';
import { applyEnvironment, frameEnvironment } from './config.js';
import { readFrameSettings, resolveLayers, resolveToolSources } from './frame-config.js';
import { request, running } from './ipc.js';
import { loginProvider } from './login.js';
import { validateModel } from './models.js';
import { searchOpenRouter } from './search.js';
import { recordSearch } from './search-record.js';
import { Frame } from './frame.js';
import { startTui } from './tui.js';
import { openFrame, openSelector, openShell, closeBrowsers, stopServer } from '../tmux/index.js';
import { confirm } from '../tmux/confirm-close.js';
const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));
function saved() {
  if(!existsSync(framesRoot)) return [];
  return readdirSync(framesRoot).filter(id=>/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)
    && statSync(join(framesRoot,id),{throwIfNoEntry:false})?.isDirectory());
}
async function prompt() {
  if(process.env.PROMPT_FILE) return readFileSync(process.env.PROMPT_FILE,'utf8');
  if(process.env.PROMPT) return process.env.PROMPT;
  if(process.stdin.isTTY) throw Error('Supply PROMPT_FILE, prompt, or stdin');
  return readFileSync(0,'utf8');
}
async function cleanup(current?:Frame) {
  const others=()=>saved().filter(s=>s!==current?.id);
  for(const s of others()) if(await running(s)) await request(s,{op:'close'});
  for(let i=0;i<300 && others().some(locked);i++) await sleep(100);
  if(others().some(locked)) throw Error('Cleanup timed out waiting for graceful frame closure');
  await current?.close();
  await closeBrowsers();
  stopServer();
}
async function main() {
  const command=process.argv[2] || 'open';const destination=process.argv[3] || process.env.id;
  if(command==='config-lint') {console.log('Instance configuration valid.');return;}
  if(command==='validate-model') {await validateModel(process.argv[3] || process.env.MODEL);return;}
  if(command==='login') return loginProvider({provider:process.argv[3] || process.env.PROVIDER,auth:process.env.AUTH});
  for(const key of ['id','MAKEFLAGS','MAKEOVERRIDES','MFLAGS','MAKELEVEL']) delete process.env[key];
  if(command==='new') return openSelector();
  if(command==='open') return destination?openFrame(validateFrameId(destination)):openSelector();
  if(command==='stop') return cleanup();
  if(command==='quit') {
    if(await confirm('Quit all Philby frames?')) await cleanup();
    else console.log('Quit cancelled.');
    return;
  }
  if(command==='window') return openShell();
  if(command==='search') {
    const frame=process.env.PHILBY_FRAME;
    if(!frame) throw Error('Run search from a Philby frame');
    const directory=paths(frame).tools;
    applyEnvironment(frameEnvironment(directory,frame,framesRoot));
    const query=await prompt();
    const results=await searchOpenRouter(query);
    console.log(await recordSearch(directory,query,results));
    return;
  }
  if(!['frame-config-lint','serve'].includes(command)) throw Error(`Unknown command: ${command}`);
  const selected=destination || process.env.PHILBY_FRAME;
  if(!selected) throw Error(`Supply id=<frame> for ${command}, or run from a frame`);
  const id=validateFrameId(selected);
  if(command==='frame-config-lint') {
    frameEnvironment(paths(id).tools,id,framesRoot);
    const settings=readFrameSettings(paths(id).tools);
    if(!settings) throw Error('Missing .state/settings.json');
    resolveLayers(settings.layers);
    resolveToolSources(paths(id).tools,settings.toolSources);
    console.log(`Frame ${id} configuration valid.`);return;
  }
  const frame=await Frame.open(id);
  const close=()=>{void frame.close().catch(e=>{console.error(String(e));process.exitCode=1;});};
  for(const signal of ['SIGTERM','SIGINT','SIGHUP'] as const) process.on(signal,close);
  if(process.stdin.isTTY) await startTui(frame,()=>cleanup(frame));
}
main().catch(e=>{console.error(String(e));process.exitCode=1;});
