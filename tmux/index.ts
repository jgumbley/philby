import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { root, framesRoot, runtimeDir, runtimeSocket, shortHash, paths, validateFrameId } from '../src/store.js';
import { frameEnvironment, invocationEnvironment, piAgentDir } from '../src/config.js';

export { root, framesRoot, runtimeDir };
type ServiceName = 'chrome' | 'firefox';
type ServiceView = {name:ServiceName;pane:string;pid:number;dead:boolean};
type PaneSource = 'frame' | 'shared';

const launcher=fileURLToPath(new URL('../src/launch.js',import.meta.url));
const panesBin=join(fileURLToPath(new URL('../..',import.meta.url)),'target','release','panes');
function panes(args:string[], input?:string) {
  const result=spawnSync(panesBin,args,{encoding:'utf8',input});
  if(result.error) throw result.error;
  if(result.status!==0) throw Error(result.stderr.trim() || `panes exited ${result.status}`);
  return result.stdout;
}
function panesInteractive(args:string[]) {
  return new Promise<void>((resolve,reject)=>{
    const child=spawn(panesBin,args,{stdio:'inherit'});
    child.on('error',reject);
    child.on('exit',code=>code===0?resolve():reject(Error(`panes exited ${code}`)));
  });
}
const server=()=>process.env.PHILBY_TMUX_SOCKET || `philby-${shortHash(framesRoot,12)}`;
const launchDirectory=()=>join(runtimeDir,`launch-${shortHash(server())}`);
const environmentFiles=new Map<string,string>();
const quote=(s:string)=>`'${s.replaceAll("'", "'\\''")}'`;
function envFile(owned:boolean,sourceEnv?:NodeJS.ProcessEnv) {
  const env:NodeJS.ProcessEnv={...(owned?(sourceEnv ?? process.env):invocationEnvironment),PHILBY_ROOT:root,PHILBY_FRAMES_DIR:framesRoot,PHILBY_TMUX_SOCKET:server(),PI_CODING_AGENT_DIR:piAgentDir};
  for(const key of ['id','MAKEFLAGS','MAKEOVERRIDES','MFLAGS','MAKELEVEL']) delete env[key];
  if(!owned) delete env.PHILBY_FRAME;
  const key=`${owned?'1':'0'}:${JSON.stringify(env)}`;
  let file=environmentFiles.get(key);
  if(!file) {
    mkdirSync(launchDirectory(),{recursive:true,mode:0o700});
    file=join(launchDirectory(),`${randomUUID()}.json`);
    writeFileSync(file,JSON.stringify(env),{flag:'wx',mode:0o600});
    environmentFiles.set(key,file);
  }
  return file;
}
function launch(action:string,...args:string[]) {
  return [process.execPath,'--disable-warning=ExperimentalWarning',launcher,envFile(false),action,...args].map(quote).join(' ');
}
export async function openFrame(id:string) {
  await panesInteractive(['open-frame',JSON.stringify({
    server:server(),root,frames_root:framesRoot,runtime_dir:runtimeDir,id,
    serve_cmd:launch('serve',id),new_window_cmd:launch('new')
  })]);
}
export async function openSelector() {
  await panesInteractive(['open-selector',JSON.stringify({
    server:server(),root,frames_root:framesRoot,runtime_dir:runtimeDir,
    pi_agent_dir:piAgentDir,node_path:process.execPath,new_window_cmd:launch('new')
  })]);
}
export function openShell() {
  panes(['open-shell',server(),root]);
}
export function markTurnResponse() {
  const pane=process.env.TMUX_PANE;
  if(process.stdin.isTTY && process.env.TMUX && pane) panes(['activity',server(),pane]);
}
export function focusPane(pane:string) {
  panes(['focus-pane',server(),root,pane]);
}
export function showEditorPane(pane:string,label:string) {
  panes(['show-editor-pane',server(),root,pane,label]);
}
export function listFramePanes(id:string) {
  validateFrameId(id);
  return JSON.parse(panes(['list-frame-panes',server(),root,id])) as {name:string;window:string;pane:string;target:string;source:string;log:string | null}[];
}
export function startPane(id:string,name:string,target:string,source:PaneSource='frame',logging?:boolean,environment?:NodeJS.ProcessEnv) {
  return JSON.parse(panes(['start-pane'],JSON.stringify({
    server:server(),root,frames_root:framesRoot,id,name,target,source,logging:logging ?? null,env_file:envFile(true,environment)
  }))) as {name:string;pane:string;log:string | null;started:boolean};
}
export async function stopPane(id:string,name:string) {
  panes(['stop-pane',server(),root,id,name]);
}
export async function closeFramePanes(id:string) {
  panes(['close-frame-panes',server(),root,id]);
}
export function defaultBrowser(id:string) {
  return frameEnvironment(paths(id).tools,id,framesRoot).DEFAULT_BROWSER;
}
export function serviceViews():ServiceView[] {
  return JSON.parse(panes(['service-views',server(),root])) as ServiceView[];
}
export function serviceSocket(name:ServiceName) {
  return runtimeSocket(`${server()}:${name}`,'@b');
}
export function openService(name:ServiceName,command:string[],cwd:string,focus=true):{pane:string;started:boolean} {
  return JSON.parse(panes(['open-service'],JSON.stringify({
    server:server(),root,frames_root:framesRoot,runtime_dir:runtimeDir,name,cwd,command,focus,new_window_cmd:launch('new')
  }))) as {pane:string;started:boolean};
}
export function closeServicePane(name:ServiceName,pane:string,pid:number) {
  panes(['close-service-pane',server(),root,runtimeDir,name,pane,String(pid)]);
}
export function terminateService(name:ServiceName,pane:string,pid:number) {
  panes(['terminate-service',server(),root,runtimeDir,name,pane,String(pid)]);
}
export async function waitForServiceExit({name,pane,pid}: ServiceView) {
  if(!Number.isSafeInteger(pid) || pid<=1) throw Error('Invalid service PID');
  const until=Date.now()+3000;
  while(Date.now()<until) {
    try {process.kill(pid,0);} catch(error) {
      if((error as NodeJS.ErrnoException).code==='ESRCH') return;
      throw error;
    }
    await sleep(25);
  }
  terminateService(name,pane,pid);
  throw Error(`${name} service did not exit after disconnect and was terminated`);
}
export async function closeServices() {
  panes(['close-services',server(),root,runtimeDir]);
}
export function stopServer() {
  environmentFiles.clear();
  panes(['stop-server',server(),root,launchDirectory()]);
}
