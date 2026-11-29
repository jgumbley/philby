import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { root, framesRoot, validateFrameId, locked, lock, paths, lastUsed } from './store.js';
import { applyEnvironment, frameEnvironment } from './config.js';
import { readFrameSettings, resolveToolSources } from './frame-config.js';
import { request, running } from './ipc.js';
import { migrateFrames } from './migration.js';
import { models } from './models.js';
import { searchOpenRouter } from './search.js';
import { recordSearch } from './search-record.js';
import { Frame, capture, ctx, migrateFrameSettings } from './frame.js';
import { selectFrame, startTui } from './tui.js';
import { openFrame, openSelector, listViews, openShell, closeBrowsers, stopServer, installCloseBinding } from '../tmux/index.js';
import type { listFramePanes } from '../tmux/index.js';
import { editorDocument } from '../tmux/pane-run.js';
import { Harness, createRegistry } from '@earendil-works/pi-durable';
import { createModels } from '@earendil-works/pi-ai';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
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
  if(command==='migrate') {
    console.log(JSON.stringify(migrateFrames(process.env.INPUT || join(root,'panes'),framesRoot),null,2));
    console.log('Reopen migrated frames before further work; existing processes retain their old paths.');
    return;
  }
  for(const key of ['id','MAKEFLAGS','MAKEOVERRIDES','MFLAGS','MAKELEVEL']) delete process.env[key];
  if(command==='name') return selectFrame(openFrame,await Promise.all(saved().sort().map(async id=>({id,running:!!await running(id),lastUsed:lastUsed(id)}))));
  if(command==='new') return openSelector();
  if(command==='reload-controls') return installCloseBinding();
  if(command==='open') return destination?openFrame(validateFrameId(destination)):openSelector();
  if(command==='list') {
    console.log('Frame ID\tState (saved = closed)');
    for(const s of saved()) console.log(`${s}\t${await running(s)?'running':'saved'}`);
    process.stdout.write(listViews());
    return;
  }
  if(command==='cleanup') return cleanup();
  if(command==='quit') {
    const input=createInterface({input:process.stdin,output:process.stdout});
    process.stdout.write('Quit all Philby frames? [y/n] ');
    for await(const answer of input) {
      const choice=answer.trim().toLowerCase();
      if(choice!=='y' && choice!=='n') {process.stdout.write('Quit all Philby frames? [y/n] ');continue;}
      input.close();
      if(choice==='y') await cleanup();else console.log('Quit cancelled.');
      return;
    }
    console.log('Quit cancelled.');return;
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
  if(command==='consult') {
    if(process.env.PHILBY_FRAME) {
      const frame=validateFrameId(process.env.PHILBY_FRAME);
      applyEnvironment(frameEnvironment(paths(frame).tools,frame,framesRoot));
    }
    const route=process.env.ROUTE || 'ask';
    if(!['ask','reason','twitter'].includes(route)) throw Error(`Unknown consultation route: ${route}`);
    const id=process.env[route.toUpperCase()+'_MODEL'];
    if(!id) throw Error(`Missing ${route.toUpperCase()}_MODEL`);
    const config=await models(id);
    const {MemoryStorage}=await import('@earendil-works/pi-durable');
    const harness=await Harness.open(new MemoryStorage(),{models:config.models,registry:createRegistry()},ctx);
    try {
      const conversation=await harness.root(ctx,{agent:{model:config.model}});
      const result=await (await conversation.submit({type:'input',content:await prompt()},ctx)).wait(ctx);
      if(result.status!=='done') throw Error(`Consultation failed: ${JSON.stringify(result)}`);
      const history=await conversation.context(ctx);
      const answer=history.messages.filter(m=>m.role==='assistant').at(-1);
      console.log(answer?.content.filter(c=>c.type==='text').map(c=>c.text).join(''));
    } finally {await harness.close(ctx);}return;
  }
  const selected=destination || process.env.PHILBY_FRAME;
  if(!selected) throw Error(`Supply id=<frame> for ${command}, or run from a frame`);
  const id=validateFrameId(selected);
  if(command==='config-migrate') {console.log(JSON.stringify(await migrateFrameSettings(id)));return;}
  if(command==='frame-config-lint') {
    frameEnvironment(paths(id).tools,id,framesRoot);
    const settings=readFrameSettings(paths(id).tools);
    if(!settings) throw Error('Missing frame.env; open a new frame or run make -C shared frame-config-migrate for a saved frame');
    resolveToolSources(paths(id).tools,settings.toolSources);
    console.log(`Frame ${id} configuration valid.`);return;
  }
  if(command==='serve') {
    const frame=await Frame.open(id);
    const close=()=>{void frame.close().catch(e=>{console.error(String(e));process.exitCode=1;});};
    for(const signal of ['SIGTERM','SIGINT','SIGHUP'] as const) process.on(signal,close);
    if(process.stdin.isTTY) await startTui(frame,()=>cleanup(frame));
    return;
  }
  if(command==='capture' && !await running(id)) {
    const path=join(paths(id).state,'durable.sqlite');if(!existsSync(path)) throw Error('No saved conversation');
    const release=lock(id);
    const h=await Harness.open(await openNodeSqliteStorage(path),{models:createModels(),registry:createRegistry()},ctx);
    try {console.log(JSON.stringify(await capture(await h.root(ctx),process.env.ALL==='1'),null,2));}finally{await h.close(ctx);release();}return;
  }
  const op:Record<string,unknown>={op:command==='new-session'?'new':command};
  if(command==='pane-start') Object.assign(op,{name:process.env.PANE,target:process.env.TARGET,source:process.env.PANE_SOURCE || 'frame'});
  if(command==='pane-list' || command==='pane-stop') {
    const panes:ReturnType<typeof listFramePanes>=await request(id,{op:'pane-list'});
    const display=panes.map(pane=>{
      const file=editorDocument(pane.source,pane.target);
      return file?{...pane,name:basename(file),target:'edit',file}:pane;
    });
    if(command==='pane-list') {console.log(JSON.stringify(display,null,2));return;}
    const selector=process.env.PANE;
    const matches=panes.filter((pane,index)=>display[index].name===selector || pane.pane===selector);
    if(matches.length>1) throw Error('Multiple panes have that name. Supply PANE=<pane ID> from pane-list.');
    op.name=matches[0]?.name ?? selector;
  }
  if(command==='thinking') {
    if(!process.env.LEVEL) throw Error('Supply LEVEL=off|minimal|low|medium|high|xhigh|max|default');
    op.level=process.env.LEVEL==='default'?null:process.env.LEVEL;
  }
  if(command==='memory' && process.env.FIELD) Object.assign(op,{field:process.env.FIELD,content:await prompt()});
  if(command==='plan-set') {
    const activeEnv=process.env.ACTIVE;
    if(activeEnv!=='0' && activeEnv!=='1' && activeEnv!=='true' && activeEnv!=='false') throw Error(`ACTIVE must be 0, 1, true, or false; got: ${activeEnv}`);
    op.active=activeEnv==='1'||activeEnv==='true';
    if(process.env.PLAN!==undefined && process.env.PLAN.trim()) op.plan=process.env.PLAN;
    else if(!op.active && (process.env.PROMPT_FILE || process.env.PROMPT || !process.stdin.isTTY)) {
      const text=await prompt();
      if(text.trim()) op.plan=text;
    }
  }
  if(command==='capture') op.all=process.env.ALL==='1';
  console.log(JSON.stringify(await request(id,op as {op:string}),null,2));
}
main().catch(e=>{console.error(String(e));process.exitCode=1;});
