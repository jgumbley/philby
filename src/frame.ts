import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createRegistry, defineExtension, defineTool, wrapTool, section, configure, Harness, LiveDoc, InboxDoc, ResetEntry, type Conversation } from '@earendil-works/pi-durable';
import { CodingTools, createBashTool, type BashToolInput } from '@earendil-works/pi-durable/tools';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import type { ToolResultMessage } from '@earendil-works/pi-ai';
import type { Models } from '@earendil-works/pi-ai/models';
import { execFile } from 'node:child_process';
import { extname, join, resolve, sep } from 'node:path';
import { readFileSync, realpathSync, statSync, rmSync, existsSync } from 'node:fs';
import type { Server } from 'node:net';
import { lock, prepare, paths, root, framesRoot } from './store.js';
import { listen, type Command } from './ipc.js';
import { models as loadModels } from './models.js';
import { modelReference, type ModelReference } from './providers.js';
import { harnessSettings, modelThinkingLevel } from './settings.js';
import { applyEnvironment, frameEnvironment } from './config.js';
import { frameContext } from './frame-context.js';
import { FrameSettingsWriteError, readFrameSettings, resolveLayers, resolveToolSources, writeFrameSettings, type FrameSettings } from './frame-config.js';
import { closeFramePanes, focusPane, listFramePanes, startPane, stopPane } from '../tmux/index.js';
export { ctx };
const sharedMakefilePath=join(root,'shared','Makefile');
function buildListen() {
  return new Promise<void>((resolve,reject)=>{
    execFile('make',['--no-print-directory','-s','-C',join(root,'shared','transcribe'),'build'],{encoding:'utf8'},(error,stdout,stderr)=>{
      if(!error) {resolve();return;}
      const detail=(stderr || stdout).trim();
      reject(Error(detail || error.message));
    });
  });
}
export const paneCommands={
  keys:{name:'keys',target:'keys-view',logging:false},
  listen:{name:'listen',target:'listen-record',logging:undefined,build:buildListen},
  git:{name:'git',target:'git-view',logging:false},
  wiki:{name:'wiki',target:'wiki-pane-view',logging:false},
} as const satisfies Record<string,{name:string;target:string;logging:boolean|undefined;build?:()=>Promise<void>}>;
export type PaneCommand = keyof typeof paneCommands;
export async function capture(conversation:Conversation, all=false) {
  if(!all) return (await conversation.context(ctx)).entries;
  const entries=[];
  let cursor;
  do {
    const page=await conversation.entries({order:'ascending'},100,cursor,ctx);
    entries.push(...page.items);
    cursor=page.next;
  } while(cursor);
  return entries;
}
function frameConfiguration(id:string,models:Models,frameSettings:FrameSettings,environment?:NodeJS.ProcessEnv) {
  const directory=paths(id).tools;
  const selected=models.getModel(frameSettings.model.provider,frameSettings.model.modelId);
  if(!selected) throw Error(`Configured frame model unavailable: ${frameSettings.model.provider}/${frameSettings.model.modelId}`);
  const layers=resolveLayers(frameSettings.layers).map(layer=>({
    ...layer,
    guidance:layer.guidancePath ? readFileSync(layer.guidancePath,'utf8').trim() : '',
    makefile:readFileSync(layer.makefilePath,'utf8')
  }));
  const layerMakefiles=new Set(layers.map(layer=>layer.makefilePath));
  return {
    frameSettings,
    guidance:[
      ...['AGENTS.md','FRAME.md'].map(name=>readFileSync(join(root,name),'utf8').trim()),
      ...layers.map(layer=>layer.guidance).filter(Boolean)
    ].join('\n\n'),
    scope:readFileSync(join(directory,'SCOPE.md'),'utf8').trim(),
    sharedMakefile:readFileSync(sharedMakefilePath,'utf8'),
    layerMakefiles:layers.map(layer=>`<${layer.name}-makefile path="${layer.makefilePath}">\n${layer.makefile}\n</${layer.name}-makefile>`).join('\n\n'),
    sources:resolveToolSources(directory,frameSettings.toolSources).filter(path=>path!==sharedMakefilePath && !layerMakefiles.has(path)),
    settings:harnessSettings(),
    thinkingLevel:frameSettings.thinkingLevel ?? modelThinkingLevel(selected) ?? null,
    shellEnv:environment ?? frameEnvironment(directory,id,framesRoot)
  };
}
const imageTypes=new Map([['.png','image/png'],['.jpg','image/jpeg'],['.jpeg','image/jpeg'],['.gif','image/gif'],['.webp','image/webp']]);
export function frameImage(directory:string,path:string) {
  if(path.split(sep).includes('..')) throw Error('Image path must stay inside the frame');
  const filePath=realpathSync(resolve(directory,path));
  if(!filePath.startsWith(realpathSync(directory)+sep)) throw Error('Image path must stay inside the frame');
  const mimeType=imageTypes.get(extname(filePath).toLowerCase());
  if(!mimeType || !imageTypes.has(extname(path).toLowerCase())) throw Error('Unsupported image extension');
  const {size,mtimeMs}=checkImageFile(filePath);
  return {filePath,mimeType,size,mtimeMs};
}
function checkImageFile(path:string) {
  const stat=statSync(path);
  if(!stat.isFile()) throw Error('Expected a regular image file');
  if(stat.size>10*1024*1024) throw Error('Image exceeds 10 MiB');
  return stat;
}
function readImage(directory:string,path:string) {
  const {filePath,mimeType}=frameImage(directory,path);
  return {filePath,image:{type:'image' as const,data:readFileSync(filePath).toString('base64'),mimeType}};
}
export async function describeImage(models:Models,directory:string,path:string,target:string,prompt?:string) {
  const {provider,modelId}=modelReference(target);
  const model=models.getModel(provider,modelId);
  if(!model) throw Error(`Unknown image model: ${target}`);
  if(!model.input.includes('image')) throw Error(`${target} does not accept images`);
  const {image,filePath}=readImage(directory,path);
  const text=prompt?.trim() || 'Describe the image in detail, including visible text.';
  const response=await models.completeSimple(model,{
    messages:[{role:'user',content:[{type:'text',text},image],timestamp:Date.now()}]
  },{signal:AbortSignal.timeout(90_000)});
  if(response.stopReason!=='stop') throw Error(response.errorMessage || `Image analysis ended: ${response.stopReason}`);
  const description=response.content.filter(c=>c.type==='text').map(c=>c.text).join('\n').trim();
  if(!description) throw Error(`${target} returned no image description`);
  return {text:description,filePath};
}
function imageResult(directory:string,path:string,text:string) {
  const {filePath,image}=readImage(directory,path);
  const output:ToolResultMessage['content']=[];
  if(text) output.push({type:'text',text});
  output.push(image);
  return {output,details:{path:filePath}};
}
function bashWithImage(directory:string) {
  return wrapTool(createBashTool(),bash=>({
    ...bash,
    parameters:{
      ...bash.parameters,
      properties:{
        ...bash.parameters.properties as object,
        image:{type:'string',minLength:1,description:'Image path relative to the frame. On success, display it inline and return it with the command output.'}
      }
    },
    async execute({image,...args}:BashToolInput & {image?:string},api,context) {
      const result=await bash.execute(args,api,context);
      if(image===undefined || result.kind || result.isError) return result;
      return {...result,...imageResult(directory,image,api.retainedOutput().text)};
    }
  }));
}
export class Frame {
  models!: Models;
  harness!: Harness;
  conversation!: Conversation;
  env!: NodeExecutionEnv;
  release!: () => void;
  server?: Server;
  closing = false;
  onClose?: () => void;
  onError: (error: unknown) => void = e => console.error(String(e));
  private closure?: Promise<void>;
  private hasLaunchedPanes = false;
  private configuration!:ReturnType<typeof frameConfiguration>;
  private settingsUpdate:Promise<unknown>=Promise.resolve();
  private admissions:Promise<unknown>=Promise.resolve();
  private constructor(readonly id: string) {}
  static async open(id: string, models?: Models, model: ModelReference | (()=>ModelReference) = ()=>modelReference(process.env.DEFAULT_MODEL)) {
    const dirs=prepare(id);
    const p = new Frame(id);
    p.release = lock(id);
    try {
      const database=join(dirs.state,'durable.sqlite');
      const saved=readFrameSettings(dirs.tools);
      if(!saved && existsSync(database)) throw Error('Missing .state/settings.json');
      const environment=frameEnvironment(dirs.tools,id,framesRoot);
      if(!models) {
        applyEnvironment(environment);
        const config=await loadModels();
        models=config.models;
        model=config.model ?? model;
      }
      p.models=models;
      const frameSettings:FrameSettings=saved ?? {model:typeof model==='function'?model():model};
      const selected=frameSettings.model;
      const selectedModel=models.getModel(selected.provider,selected.modelId);
      if(!selectedModel) throw Error(`${saved ? 'Saved model' : 'Model'} unavailable: ${selected.provider}/${selected.modelId}`);
      p.configuration=frameConfiguration(id,models,frameSettings,environment);
      if(!saved) writeFrameSettings(dirs.tools,frameSettings);
      p.env = new NodeExecutionEnv({cwd:dirs.tools, shellEnv:environment});
      const showImage = defineTool({
        name: 'show_image',
        description: 'Display a frame image inline. For text-only models, set target to send just this image and prompt to a vision model and receive text instead of pixels.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Path to the image file' },
            target: {type:'string',description:'Vision provider/model-id, e.g. openrouter/z-ai/glm-5.3-flash'},
            prompt: {type:'string',description:'Question for the target model. Defaults to a detailed description.'},
          },
          required: ['path'],
        } as const,
        async execute(args) {
          const {path,target,prompt}=args as {path:string;target?:string;prompt?:string};
          if(target!==undefined) {
            const {text,filePath}=await describeImage(p.models,dirs.tools,path,target,prompt);
            return {output:[{type:'text' as const,text}],details:{path:filePath}};
          }
          if(prompt!==undefined) throw Error('Supply target with prompt');
          return imageResult(dirs.tools,path,`Displayed ${path}`);
        },
      });
      const registry = createRegistry(); registry.install(CodingTools);
      registry.install(defineExtension({name:'philby', tools:[showImage], wraps:[bashWithImage(dirs.tools)], hooks:[frameContext], sections:[
        section('frame-guidance', () => p.configuration.guidance || undefined,{tag:false}),
        section('frame-scope', () => p.configuration.scope || undefined,{tag:false}),
        section('shared-makefile', () => p.configuration.sharedMakefile),
        section('layer-makefiles', () => p.configuration.layerMakefiles || undefined,{tag:false}),
        section('tool-sources', () => p.configuration.sources.length ? `Make sources to read on demand:\n${p.configuration.sources.join('\n')}` : undefined)
      ]}));
      p.harness = await Harness.open(await openNodeSqliteStorage(database), {models, registry, settings: () => p.configuration.settings, env: () => p.env, onReport:e => p.onError(e.error)}, ctx);
      p.conversation = await p.harness.root(ctx, {init:(tx,id)=>configure(tx,id,{model:selected,cwd:dirs.tools})});
      await p.conversation.configure({model:selected,thinkingLevel:p.configuration.thinkingLevel},ctx);
      for(const name of new Set(environment.PANES?.match(/\S+/g))) await p.operation({op:'pane-start',name,target:name,source:'frame'});
      p.server = await listen(id, c => p.operation(c));
      p.harness.resume();
      return p;
    } catch(e) { await p.close(); throw e; }
  }
  private updateSettings(change:(current:FrameSettings)=>FrameSettings) {
    const update=this.settingsUpdate.then(async()=>{
      if(this.closing) throw Error('Frame is closing');
      const directory=paths(this.id).tools;
      const current=readFrameSettings(directory);
      if(!current) throw Error('Missing .state/settings.json');
      const next=change(current);
      let published=false;
      try {
        writeFrameSettings(directory,next);
        published=true;
        const selected=this.models.getModel(next.model.provider,next.model.modelId);
        if(!selected) throw Error('Configured frame model unavailable');
        await this.conversation.configure({model:next.model,thinkingLevel:next.thinkingLevel ?? modelThinkingLevel(selected) ?? null},ctx);
      } catch(error) {
        if(published || error instanceof FrameSettingsWriteError) await this.close();
        throw error;
      }
    });
    this.settingsUpdate=update.catch(()=>{});
    return update;
  }
  private admit<T>(operation:()=>Promise<T>) {
    const admitted=this.admissions.then(operation);
    this.admissions=admitted.catch(()=>{});
    return admitted;
  }
  async operation(c: Command): Promise<unknown> {
    if (this.closing) throw Error('Frame is closing');
    switch(c.op) {
      case 'status': return {id:this.id,pid:process.pid,work:await this.harness.inspect(ctx)};
      case 'pane-start': {
        if(typeof c.name!=='string' || typeof c.target!=='string') throw Error('Supply PANE=<name> and TARGET=<make-target>');
        if(c.source!=='frame' && c.source!=='shared') throw Error('Pane targets must come from the frame or shared Makefile');
        if(c.logging!==undefined && typeof c.logging!=='boolean') throw Error('Pane logging must be a boolean');
        const receipt=startPane(this.id,c.name,c.target,c.source,c.logging,this.configuration.shellEnv);
        this.hasLaunchedPanes=true;
        return receipt;
      }
      case 'pane-list': return listFramePanes(this.id);
      case 'pane-stop': {
        if(typeof c.name!=='string') throw Error('Supply PANE=<name>');
        await stopPane(this.id,c.name);
        return {stopped:true};
      }
      case 'keys':
      case 'listen':
      case 'git':
      case 'wiki': {
        const spec=paneCommands[c.op];
        if('build' in spec) await spec.build();
        if(this.closing) throw Error('Frame is closing');
        const shellEnv=c.op==='git'
          ? frameEnvironment(paths(this.id).tools,this.id,framesRoot)
          : this.configuration.shellEnv;
        const receipt=startPane(this.id,spec.name,spec.target,'shared',spec.logging,shellEnv);
        this.hasLaunchedPanes=true;
        if(c.op==='git' || c.op==='keys') {
          focusPane(receipt.pane);
          return receipt;
        }
        const command=`/${c.op}`;
        const note=receipt.started
          ? `User ran ${command}. Pane ${receipt.name} (${receipt.pane}) started${receipt.log ? ` (log: ${receipt.log})` : ''}.`
          : `User ran ${command}. Pane ${receipt.name} (${receipt.pane}) is already running${receipt.log ? ` (log: ${receipt.log})` : ''}.`;
        await this.admit(async()=>{
          if(this.closing) throw Error('Frame is closing');
          await this.conversation.submit({
            type:'write',
            entry:{kind:'philby.command',data:{command,...receipt},model:[{role:'user',content:note,timestamp:Date.now()}]}
          },ctx);
        });
        return receipt;
      }
      case 'git-commit': {
        const commits=Array.isArray(c.commits)?c.commits.filter((line):line is string=>typeof line==='string' && Boolean(line.trim())).map(line=>line.trim()):[];
        if(!commits.length) return {recorded:false};
        const repo=typeof c.repo==='string' && c.repo.trim() ? c.repo.trim() : '';
        const suffix=repo ? ` (${repo})` : '';
        const note=commits.length===1
          ? `User committed in /git${suffix}: ${commits[0]}`
          : `User committed in /git${suffix}:\n${commits.join('\n')}`;
        await this.admit(async()=>{
          if(this.closing) throw Error('Frame is closing');
          await this.conversation.submit({
            type:'write',
            entry:{kind:'philby.command',data:{command:'/git',...(repo?{repo}:{}),commits},model:[{role:'user',content:note,timestamp:Date.now()}]}
          },ctx);
        });
        return {recorded:true};
      }
      case 'model': {
        const target=typeof c.provider==='string' && typeof c.modelId==='string' ? this.models.getModel(c.provider,c.modelId) : undefined;
        if(!target) throw Error(`Model unavailable: ${c.provider}/${c.modelId}`);
        const thinkingLevel=modelThinkingLevel(target);
        await this.updateSettings(current=>({...current,model:{provider:target.provider,modelId:target.id},thinkingLevel:thinkingLevel ?? current.thinkingLevel}));
        return {model:{provider:target.provider,modelId:target.id}};
      }
      case 'input': {
        const content = String(c.content ?? ''); if (!content.trim()) throw Error('Empty prompt');
        return this.admit(async()=>{
          const sub = await this.conversation.submit({type:'input',content,requestId:c.id ? String(c.id) : undefined,whenBusy:'followUp'},ctx);
          return {accepted:sub.id};
        });
      }
      case 'stop': {
        const data = await this.harness.snapshot(LiveDoc,this.conversation.id,ctx);
        if (data?.run?.taskId) {
          await this.harness.abortTask(data.run.taskId,ctx);
          await this.harness.waitForTask(data.run.taskId,ctx);
        }
        return {stopped:true};
      }
      case 'close': {
        if(c.pane!==undefined && c.pane!==process.env.TMUX_PANE) throw Error('The selected frame terminal has changed');
        await this.close(); return {closed:true};
      }
      case 'new': return this.admit(()=>{
        const update=this.settingsUpdate.then(async()=>{
          if(this.closing) throw Error('Frame is closing');
          const saved=readFrameSettings(paths(this.id).tools);
          if(!saved) throw Error('Missing .state/settings.json');
          const configuration=frameConfiguration(this.id,this.models,saved);
          await this.conversation.abort(ctx,{background:true});
          await this.env.cleanup(ctx);
          await this.conversation.commit(async tx => {
            const inbox = await tx.doc(InboxDoc, this.conversation.id);
            for(const item of inbox.items) tx.settleSubmission(item.id,{status:'unanswered',reason:'aborted'});
            inbox.items=[];
            await configure(tx,this.conversation.id,{model:saved.model,thinkingLevel:configuration.thinkingLevel});
            await tx.appendEntry(ResetEntry, this.conversation.id, {head:'self'});
          },ctx);
          this.configuration=configuration;
          this.env=new NodeExecutionEnv({cwd:paths(this.id).tools,shellEnv:configuration.shellEnv});
          return {reset:true};
        });
        this.settingsUpdate=update.catch(()=>{});
        return update;
      });
      case 'capture': return capture(this.conversation,c.all===true);
      default: throw Error(`Unknown operation: ${c.op}`);
    }
  }
  close() {
    if(this.closure) return this.closure;
    this.closing=true;
    this.closure=(async()=>{
      this.server?.close();
      try {
        await this.admissions;
        if(this.hasLaunchedPanes) await closeFramePanes(this.id);
      }
      finally {
        try { await this.harness?.close(ctx); }
        finally {
          try { await this.env?.cleanup(ctx); }
          finally {
            rmSync(paths(this.id).socket,{force:true});
            this.release();this.onClose?.();
          }
        }
      }
    })();
    return this.closure;
  }
}
