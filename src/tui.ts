import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { paths, root } from './store.js';
import type { AssistantMessage, ToolResultMessage } from '@earendil-works/pi-ai';
import { TuiMainScreen, ProcessTerminal, Editor, Markdown, Text, Container, Loader, matchesKey, type Component, type MarkdownTheme } from '@earendil-works/pi-tui';
import { AgentDoc, LiveDoc, type AgentState, type LiveState } from '@earendil-works/pi-durable';
import { ModelRuntime, ModelSelectorComponent, initTheme } from '@earendil-works/pi-coding-agent';
import { modelScope } from './models.js';
import { Frame, ctx, frameImage, paneCommands, type PaneCommand } from './frame.js';
import { confirm } from '../tmux/confirm-close.js';
const plain=(s:string)=>s;
const dim=(s:string)=>`\x1b[90m${s}\x1b[39m`;
const toolIcons:Record<string,string>={bash:'⚡',read:'📖',write:'✍️',edit:'✏️',show_image:'🖼️'};
type RenderedImage={key:string;lines:string[]};
const fileImages=new Map<string,RenderedImage>();
const panesBin=fileURLToPath(new URL('../../target/release/panes',import.meta.url));
function setTmuxWorking(working:boolean) {
  if(!process.env.TMUX || !process.env.TMUX_PANE) return;
  const pane=process.env.TMUX_PANE;
  const args=working
    ? ['set-option','-w','-t',pane,'@philby_working','1',';','if-shell','-t',pane,'-F','#{session_attached}','refresh-client -S']
    : ['set-option','-wu','-t',pane,'@philby_working',';','if-shell','-t',pane,'-F','#{session_attached}','refresh-client -S'];
  execFileSync('tmux',args,{stdio:'ignore'});
}
function tmuxDepth():number {
  if(!process.env.TMUX) return 0;
  try {
    const out=execFileSync(panesBin,['kitty-passthrough',process.execPath,'-e','process.stdout.write(process.env.PHILBY_TMUX_DEPTH||"1")'],{encoding:'utf8',stdio:['ignore','pipe','pipe']});
    return Number(out.trim()) || 1;
  } catch {
    return process.env.PHILBY_TMUX_SOCKET ? 2 : 1;
  }
}
function wrapTmux(seq:string,layers:number):string {
  let out=seq;
  for(let i=0;i<layers;i++) out=`\x1bPtmux;${out.replaceAll('\x1b','\x1b\x1b')}\x1b\\`;
  return out;
}
function imageRoute() {
  const layers=tmuxDepth();
  if(layers>0) execFileSync('tmux',['set','-p','allow-passthrough','on'],{stdio:'ignore'});
  return layers;
}
function imageLines(input:Buffer,layers:number) {
  const raw=execFileSync('kitten',['icat','--passthrough=none','--unicode-placeholder','--transfer-mode=stream','--stdin=yes'],{encoding:'utf8',input,maxBuffer:50*1024*1024});
  const rendered=layers>0 ? raw.replace(/\x1b_G[\s\S]*?\x1b\\/g,seq=>wrapTmux(seq,layers)) : raw;
  const lines=rendered.split('\n');
  const fg=lines[0]?.match(/\x1b\[38[:;][0-9:;]+m/)?.[0];
  return fg ? lines.map((line,i)=>i>0 && line ? fg+line : line) : lines;
}
type ImageSource={id:string;version?:number[];cache:Map<string,RenderedImage>;load:()=>string[]};
function fileImage(directory:string,path:string):ImageSource {
  const {filePath,mtimeMs,size}=frameImage(directory,path);
  return {id:filePath,version:[mtimeMs,size],cache:fileImages,load:()=>imageLines(readFileSync(filePath),imageRoute())};
}
export function kittyImage(directory:string,path:string,snapshot?:ImageSource):Component {
  return {invalidate:()=>{},render(width){
    try {
      const {id,version,cache,load}=snapshot ?? fileImage(directory,path);
      const key=JSON.stringify([width,process.env.TMUX,version]);
      const cached=cache.get(id);
      if(cached?.key===key) return cached.lines;
      const lines=load();
      if(!snapshot) {
        cache.delete(id);
        if(cache.size>=256) cache.delete(cache.keys().next().value!);
      }
      cache.set(id,{key,lines});
      return lines;
    } catch {
      return new Text(dim(`Image unavailable: ${path}`),0,0).render(width);
    }
  }};
}
const toolIcon=(name:string)=>toolIcons[name] || '🔧';
const accent=(s:string)=>`\x1b[36m${s}\x1b[39m`;
const selectTheme={selectedPrefix:accent,selectedText:accent,description:dim,scrollInfo:dim,noMatch:dim};
const theme:MarkdownTheme={heading:accent,link:accent,linkUrl:dim,code:accent,codeBlock:plain,codeBlockBorder:dim,quote:dim,quoteBorder:dim,hr:dim,listBullet:dim,bold:s=>`\x1b[1m${s}\x1b[22m`,italic:plain,strikethrough:plain,underline:plain};
function textContent(content: any): string { return typeof content === 'string' ? content : (content || []).filter((c:any)=>c.type==='text').map((c:any)=>c.text).join(''); }
export function assistantWarnings(message:Pick<AssistantMessage,'stopReason'|'content'|'errorMessage'>):string[] {
  const warnings:string[]=[];
  if(message.errorMessage) warnings.push(message.errorMessage);
  if(message.stopReason==='length') warnings.push('Output token limit reached; response incomplete. Retry with smaller file changes or a larger output allowance.');
  if(message.stopReason==='aborted') warnings.push('Generation cancelled; response may be incomplete.');
  for(const part of message.content) if(part.type==='toolCall' && part.argumentsError) warnings.push(`${part.name} was not executed: invalid tool arguments. ${part.argumentsError.split('\n')[0]}`);
  return warnings;
}
export async function startTui(frame:Frame) {
  initTheme();
  const tui=new TuiMainScreen(new ProcessTerminal());
  const history=new Container();
  const images=new Map<string,RenderedImage>();
  const activity=new Container();
  const status=new Text('',0,0);
  const info=new Text('',0,0);
  const editor=new Editor(tui,{borderColor:dim,selectList:selectTheme});
  const input=new Container();input.addChild(editor);
  tui.addChild(history);tui.addChild(activity);tui.addChild(status);tui.addChild(info);tui.addChild(input);tui.setFocus(editor);
  let expanded=false;let panel='';let confirming=false;let quitting=false;let working=false;
  let loader:Loader|undefined;let startedAt=0;
  let modelPicker:ModelSelectorComponent|undefined;let selectingModel=false;
  const state=await frame.conversation.watch(ctx);
  let tail=state.value.entries.at(-1)?.id;
  let transcript=await frame.conversation.context(ctx);
  const currentModel=()=>(state.value.docs[AgentDoc.definition.kind] as AgentState | undefined)?.model;
  const transcriptImages=()=>{
    const components=new Map<ToolResultMessage,Component>();
    let layers:number|undefined;
    for(const entry of transcript.entries) for(const message of entry.model || []) {
      if(message.role!=='toolResult' || message.isError || (message.toolName!=='show_image' && message.toolName!=='bash')) continue;
      const path=(message.details as {path?:string} | undefined)?.path;
      if(!path) continue;
      const image=message.content.find(part=>part.type==='image');
      const snapshot=image && {
        id:`${entry.id}:${message.toolCallId}`,cache:images,
        load:()=>imageLines(Buffer.from(image.data,'base64'),layers??=imageRoute())
      };
      components.set(message,kittyImage(paths(frame.id).tools,path,snapshot));
    }
    return components;
  };
  let pictures=transcriptImages();
  for(const picture of pictures.values()) {
    await setImmediate();
    if(frame.closing) return;
    picture.render(tui.terminal.columns);
  }
  const render=()=>{
    if(confirming) return;
    history.clear();
    for(const e of transcript.entries) {
      for(const m of e.model || []) {
      if(m.role==='system') continue;
      if(m.role==='toolResult') {
        const picture=pictures.get(m);
        if(picture) history.addChild(picture);
        if(!expanded && !m.isError) continue;
        const output=textContent(m.content);
        history.addChild(new Text(dim(`${m.isError?'⚠️':toolIcon(m.toolName)} ${expanded ? output : output.split('\n').slice(0,2).join('\n').slice(0,220)}`),0,0));
      } else {
        const text=textContent(m.content);
        if(m.role==='assistant') for(const warning of assistantWarnings(m)) history.addChild(new Text('! '+warning,0,0));
        if(e.kind==='philby.command') {if(text) history.addChild(new Text(dim(`› ${text}`),0,0));}
        else if(text) history.addChild(new Markdown(m.role==='user'?`**you**  ${text}`:text,0,1,theme));
        if(m.role==='assistant' && expanded) for(const c of m.content) if(c.type==='toolCall') history.addChild(new Text(dim(`${toolIcon(c.name)} ${JSON.stringify(c.arguments)}`),0,0));
      }
    }
    }
    const live=state.value.docs[LiveDoc.definition.kind] as LiveState | undefined;
    const nextWorking=Boolean(live?.run);
    if(nextWorking!==working) {working=nextWorking;setTmuxWorking(working);}
    if(live?.run) {
      if(!loader) {
        startedAt=performance.now();
        loader=new Loader(tui,accent,dim,'',{frames:['🕵️ ●','🕵️  ','🕵️ ●','🕵️  ','🕵️ ●','🕵️  ','🕵️  ','🕵️  '],intervalMs:180});
        activity.addChild(loader);
      }
      const seconds=Math.floor((performance.now()-startedAt)/1000);
      loader.setMessage(`${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}`);
    } else if(loader) {loader.stop();loader=undefined;activity.clear();}
    const partial=textContent(live?.generation?.message?.content);
    if(partial) history.addChild(new Markdown(partial,0,1,theme));
    for(const tool of live?.tools || []) if(tool.status!=='done') history.addChild(new Text(dim(`${toolIcon(tool.name)} ${tool.status}${expanded && tool.output ? '\n'+tool.output : ''}`),0,0));
    const model=currentModel();
    status.setText(accent(frame.id)+dim(`  ${model?.modelId || ''}  ${working?'working':'ready'}`));
    info.setText(panel || dim(`/keys · /listen · /git · /wiki · /model · /new · /close · /stop`));
    tui.requestRender();
  };
  state.start(async call=>{
    if(call.kind!=='value' || frame.closing)return;
    const next=call.value.entries.at(-1)?.id;
    if(next!==tail) {
      const updated=await frame.conversation.context(ctx);
      if(updated.head?.id!==transcript.head?.id) images.clear();
      transcript=updated;tail=next;
      pictures=transcriptImages();
    }
    if(!frame.closing)render();
  });
  void state.closed.then(end=>{if(end.kind==='failed' || end.kind==='listener_error')frame.onError(end.error);});
  const timer=setInterval(render,1000);
  frame.onError=e=>{if(frame.closing){console.error(String(e));process.exitCode=1;}else{panel=String(e);render();}};
  const closeModelPicker=(message:string)=>{
    modelPicker?.dispose();modelPicker=undefined;input.clear();input.addChild(editor);tui.setFocus(editor);panel=message;render();
  };
  async function chooseModel() {
    const runtime=frame.models;
    if(!(runtime instanceof ModelRuntime)) throw Error('Model selection requires the Pi model runtime');
    const selection=await modelScope(runtime);
    const current=currentModel();
    if(frame.closing) return;
    const selected=current?runtime.getModel(current.provider,current.modelId):undefined;
    modelPicker=new ModelSelectorComponent(tui,selected,runtime,selection.scopedModels,choice=>{
      if(selectingModel) return;
      selectingModel=true;
      void frame.operation({op:'model',provider:choice.provider,modelId:choice.id})
        .then(()=>closeModelPicker(`Model set to ${choice.id}; applies to the next model request.`))
        .catch(error=>closeModelPicker(String(error)))
        .finally(()=>{selectingModel=false;});
    },()=>closeModelPicker('Model selection cancelled.'));
    editor.setText('');input.clear();input.addChild(modelPicker);tui.setFocus(modelPicker);
    panel=[...selection.errors,'Choose a model · Type to search · ↑/↓ select · Enter applies · Esc cancels'].join('\n');render();
  }
  async function submit(input:string) {
    if(quitting || confirming) return;
    try {
      const [command,...parts]=input.split(' ');const rest=parts.join(' ');
      if(command==='/stop') {
        if(rest) throw Error(`/stop takes no arguments; got: ${rest}`);
        editor.setText('');
        confirming=true;
        tui.stop({preserveScreen:true});
        let confirmed=false;
        try {confirmed=await confirm('Quit all Philby frames?');}
        finally {confirming=false;}
        if(frame.closing) return;
        tui.start();
        if(confirmed) {
          quitting=true;panel='Closing all Philby frames…';render();tui.renderNow();
          await promisify(execFile)('make',['stop'],{cwd:root});
          return;
        }
        panel='Quit cancelled.';render();tui.renderNow();return;
      }
      if(command==='/close') {await frame.close();return;}
      if(command==='/model') {await chooseModel();return;}
      if(command==='/new') {
        if(rest) throw Error(`/new takes no arguments; got: ${rest}`);
        panel='Cancelling all work…';render();
        await frame.operation({op:'new'});
        panel='All work cancelled. Fresh session started.';
      } else if(command.startsWith('/') && Object.hasOwn(paneCommands,command.slice(1))) {
        if(rest) throw Error(`${command} takes no arguments; got: ${rest}`);
        const op=command.slice(1) as PaneCommand;
        panel=`Starting ${op}…`;render();
        const receipt=await frame.operation({op}) as {name:string;pane:string;started:boolean};
        panel=receipt.started ? `Started ${receipt.name} in pane ${receipt.pane}.` : `${receipt.name} already running in pane ${receipt.pane}.`;
      } else if(command.startsWith('/')) throw Error(`Unknown command: ${command}`);
      else { await frame.operation({op:'input',content:input});panel=''; }
      editor.addToHistory(input);editor.setText('');render();
    } catch(e) {quitting=false;frame.onError(e);}
  }
  editor.onSubmit=input=>{void submit(input);};
  tui.addInputListener(data=>{
    if(quitting || confirming) return {consume:true};
    if(modelPicker) {
      if(selectingModel) return {consume:true};
      if(matchesKey(data,'escape') || matchesKey(data,'ctrl+c') || matchesKey(data,'ctrl+d')) {closeModelPicker('Model selection cancelled.');return {consume:true};}
      modelPicker.handleInput(data);
      tui.requestRender();return {consume:true};
    }
    if(matchesKey(data,'ctrl+o')) {expanded=!expanded;render();return {consume:true};}
    if(matchesKey(data,'escape')) {void frame.operation({op:'stop'}).catch(frame.onError);return {consume:true};}
    if(matchesKey(data,'ctrl+c') || matchesKey(data,'ctrl+d')) {void frame.close().catch(frame.onError);return {consume:true};}
  });
  frame.onClose=()=>{if(working){working=false;setTmuxWorking(false);}modelPicker?.dispose();loader?.stop();clearInterval(timer);void state.stop();if(!confirming) tui.stop();};
  tui.start();render();
}
