import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
const directory=mkdtempSync(join(tmpdir(),'philby-tmux-'));
const socket=`philby-test-${process.pid}`;
const root=resolve('.');
const env={...process.env,PHILBY_FRAMES_DIR:join(directory,'frames'),PHILBY_TMUX_SOCKET:socket,PHILBY_TEST_PROVIDER:'1',PHILBY_DETACHED:'1',PI_OFFLINE:'1'};
function run(program:string,args:string[],input?:string,environment:NodeJS.ProcessEnv=env):Promise<string> {
  return new Promise((resolve,reject)=>{const p=spawn(program,args,{env:environment,cwd:root,stdio:['pipe','pipe','pipe']});let out='',err='';p.stdout.on('data',c=>out+=c);p.stderr.on('data',c=>err+=c);p.on('error',reject);p.on('exit',code=>code===0?resolve(out):reject(Error(`${program} ${args.join(' ')}: ${code}\n${out}\n${err}`)));p.stdin.end(input);});
}
const make=(...args:string[])=>run('make',['--no-print-directory',...args]);
function cli(command:string,id?:string,variables:NodeJS.ProcessEnv={},input?:string) {
  return run(process.execPath,['dist/src/cli.js',command,...(id?[id]:[])],input,{...env,...variables});
}
const tmux=(...args:string[])=>run('tmux',['-L',socket,...args]);
process.env.PHILBY_FRAMES_DIR=env.PHILBY_FRAMES_DIR;
const {request,running}=await import('../../src/ipc.js');
const screenOf=(target:string)=>tmux('capture-pane','-p','-t',target);
function terminalCommand(command:string[]):[string,string[]] {
  if(process.platform==='darwin') return ['/bin/sh',['-c','cat | exec script -qF /dev/null "$@"','philby-test',...command]];
  if(process.platform==='linux') return ['script',['-qfec',command.map(arg=>`'${arg.replaceAll("'","'\\''")}'`).join(' '),'/dev/null']];
  throw Error(`Terminal tests do not support ${process.platform}`);
}
async function until(fn:()=>Promise<boolean>) {for(let i=0;i<100;i++){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw Error('Timed out');}
async function selector(title='Open a frame') {
  await until(async()=> (await tmux('capture-pane','-p','-t','philby:')).includes(title));
  return (await tmux('display-message','-p','-t','philby:','#{pane_id}')).trim();
}
async function selectorByName() {
  const pane=await selector();
  await tmux('send-keys','-t',pane,'Tab');
  return selector('Tab sort (name)');
}
test('terminal wrapper preserves literal arguments, supplies a TTY and propagates failure',async()=>{
  const literal="spaces 'quotes' $HOME `literal` $(literal)";
  const output=await run(...terminalCommand([process.execPath,'-e',"if(!process.stdin.isTTY) process.exit(2); process.stdout.write(process.argv[1])",literal]));
  assert.ok(output.endsWith(literal),JSON.stringify(output));
  await assert.rejects(run(...terminalCommand([process.execPath,'-e','process.exit(17)'])),/: 17\n/);
});
test('visiting dream and notify acknowledges their bells independently',async()=>{
  const inbox=join(directory,'notification state');
  mkdirSync(inbox);
  const display=await tmux('-f','tmux/philby.conf','new-session','-d','-P','-F','#{session_name}','-n','dream');
  let output='';
  const client=spawn(...terminalCommand(['env','-u','TMUX','tmux','-L',socket,'attach','-t',display.trim()]),{env:{...env,TERM:'xterm'}});
  client.stdout.setEncoding('utf8').on('data',data=>output+=data);
  try {
    await tmux('set','-w','@philby_frame','dream',';','set','-w','@philby_agent','1',';','set','-w','@philby_working','1');
    assert.match(await tmux('display-message','-p','#{E:window-status-format}'),/🌙 dream/);
    await tmux('set','-wu','@philby_working');
    assert.match(await tmux('display-message','-p','#{E:window-status-format}'),/🌙 dream/);
    await tmux('set','@philby_notify_dir',inbox,';','new-window','-d','-n','notify');
    await tmux('set','-wt',':notify','@philby_frame','notify',';','set','-wt',':notify','@philby_agent','1');
    await until(async()=>output.includes('🕊'));
    writeFileSync(join(inbox,'inbox.log'),'test\n');
    await until(async()=>output.includes('🔔'));
    output='';
    await tmux('select-window','-t',':notify');
    await until(async()=>output.includes('🕊'));
    assert.ok(existsSync(join(inbox,'seen')));
    const dream=join(directory,'dream state');
    mkdirSync(dream);
    writeFileSync(join(dream,'seen'),'');
    output='';
    await tmux('set','-wt',':dream','@philby_dream_dir',dream);
    await until(async()=>output.includes('🌙'));
    output='';
    writeFileSync(join(dream,'inbox.log'),'test\n');
    await until(async()=>output.includes('🔔'));
    output='';
    await tmux('select-window','-t',':dream');
    await until(async()=>output.includes('🌙'));
    assert.ok(statSync(join(dream,'seen')).mtimeMs>=statSync(join(dream,'inbox.log')).mtimeMs);
  } finally {
    spawnSync('tmux',['-L',socket,'kill-server']);
    client.kill();
  }
});
test('configured panes use their frame environment and return only when the frame reopens',async()=>{
  const first="first 'value' $HOME `literal` $(literal)",second='second invocation';
  const frameEnv=(value?:string):NodeJS.ProcessEnv=>({...env,PHILBY_LAUNCH_VALUE:value});
  const open=(name:string,value?:string)=>run('make',['--no-print-directory',`id=${name}`],undefined,frameEnv(value));
  const tools=(name:string)=>join(env.PHILBY_FRAMES_DIR,name);
  for(const name of ['one','two','three']) {
    mkdirSync(join(tools(name),'.state'),{recursive:true});
    writeFileSync(join(tools(name),'SCOPE.md'),'');
    writeFileSync(join(tools(name),'.env.schema'),'# @defaultRequired=false\n\n# @type=string\nLAUNCH_CONFIG=\n');
    writeFileSync(join(tools(name),'.env'),`LAUNCH_CONFIG=${name}\nPANES="probe probe"\n`);
    writeFileSync(join(tools(name),'.state','settings.json'),JSON.stringify({model:'test/test'}));
    writeFileSync(join(tools(name),'Makefile'),'probe:\n\t@echo FIRST-$$PHILBY_FRAME\n\t@node probe.mjs\n');
    writeFileSync(join(tools(name),'probe.mjs'),"import {writeFileSync} from 'node:fs';\nwriteFileSync('environment.json',JSON.stringify({value:process.env.PHILBY_LAUNCH_VALUE,config:process.env.LAUNCH_CONFIG,selector:process.env.id ?? null,frame:process.env.PHILBY_FRAME,pane:process.env.TMUX_PANE,root:process.env.PHILBY_ROOT,frames:process.env.PHILBY_FRAMES_DIR}));\n");
  }
  let snapshots:string|undefined;
  try {
    await Promise.all([open('one',first),open('one',first)]);
    assert.equal((await tmux('list-windows','-F','#{window_name}')).trim(),'one\nprobe');
    await tmux('set-environment','-g','PHILBY_LAUNCH_VALUE','stale-server-value');
    await tmux('set-environment','-g','LAUNCH_CONFIG','stale-config-value');
    await tmux('set-environment','-g','id','stale-frame');
    await open('two',second);
    await open('three');
    const command=await tmux('show-options','-gv','@philby_new_window');
    const launchFile=command.match(/'([^']+\.json)'/)?.[1];
    assert.ok(launchFile,command);
    snapshots=resolve(launchFile,'..');
    assert.equal(statSync(snapshots).mode&0o777,0o700);
    assert.equal(statSync(launchFile).mode&0o777,0o600);
    assert.equal(JSON.parse(readFileSync(launchFile,'utf8')).id,undefined);
    const commands=command+await tmux('list-panes','-a','-F','#{pane_start_command}');
    assert.equal(commands.includes(first),false);
    assert.equal(commands.includes(second),false);
    assert.doesNotMatch(commands,/PHILBY_LAUNCH_VALUE|stale-server-value|stale-config-value/);
    const panes=(id:string)=>request(id,{op:'pane-list'});
    for(const [name,value] of [['one',first],['two',second],['three',undefined]] as const) {
      const [probe]=await panes(name);
      assert.equal(probe.name,'probe');
      await until(async()=>existsSync(join(tools(name),'environment.json')));
      assert.deepEqual(JSON.parse(readFileSync(join(tools(name),'environment.json'),'utf8')),{...(value===undefined?{}:{value}),config:name,selector:null,frame:name,pane:probe.pane,root,frames:env.PHILBY_FRAMES_DIR});
      assert.deepEqual(readFileSync(probe.log,'utf8').match(/FIRST-\w+/g),[`FIRST-${name}`]);
      assert.deepEqual(await request(name,{op:'capture'}),[]);
    }
    await make('-C','shared','pane-stop','id=one','PANE=probe');
    await open('one',first);
    assert.deepEqual(await panes('one'),[]);
    await tmux('send-keys','-t','philby:one','/new','Enter');
    await until(async()=>(await tmux('capture-pane','-p','-t','philby:one')).includes('Fresh session started'));
    assert.deepEqual(await panes('one'),[]);
    const other=await panes('two');
    const makefile=join(tools('one'),'Makefile');
    writeFileSync(makefile,readFileSync(makefile,'utf8').replace('FIRST-','REOPEN-'));
    const edited=readFileSync(makefile,'utf8');
    await request('one',{op:'close'});
    await open('one',first);
    const [reopened]=await panes('one');
    await until(async()=>readFileSync(reopened.log,'utf8').includes('REOPEN-one'));
    assert.deepEqual(readFileSync(reopened.log,'utf8').match(/(?:FIRST|REOPEN)-\w+/g),['FIRST-one','REOPEN-one']);
    assert.equal(readFileSync(makefile,'utf8'),edited);
    assert.deepEqual(await panes('two'),other);
    await tmux('send-keys','-t','philby:two','still here','Enter');
    await until(async()=>(await screenOf('philby:two')).includes('Received: still here'));
    await make('stop');
    assert.equal(existsSync(snapshots),false);
  } finally {await make('stop').catch(()=>{});spawnSync('tmux',['-L',socket,'kill-server']);rmSync(directory,{recursive:true,force:true});}
});
test('interactive Make shows philby in the enclosing tmux window until detach',async()=>{
  const outerSocket=`${socket}-outer`;
  const outer=(...args:string[])=>run('tmux',['-L',outerSocket,...args]);
  try {
    const pane=(await run('tmux',['-L',outerSocket,'-f','/dev/null','new-session','-dP','-F','#{pane_id}','-c',root,'/bin/sh'],undefined,{...env,TMUX:'',KITTY_WINDOW_ID:undefined,PHILBY_DETACHED:''})).trim();
    await outer('set-option','-w','-t',pane,'automatic-rename-format','outer-shell');
    const name=()=>outer('display-message','-p','-t',pane,'#{window_name}');
    await until(async()=>(await name()).trim()==='outer-shell');
    await outer('send-keys','-t',pane,'make','Enter');
    await until(async()=>(await name()).trim()==='philby');
    assert.equal((await tmux('display-message','-p','-t','philby:','#{window_name}')).trim(),'+');
    await tmux('detach-client','-s','philby');
    await until(async()=>(await name()).trim()==='outer-shell');
  } finally {
    await make('stop').catch(()=>{});
    spawnSync('tmux',['-L',outerSocket,'kill-server']);
    spawnSync('tmux',['-L',socket,'kill-server']);
    rmSync(directory,{recursive:true,force:true});
  }
});
test('bare Make starts one selector without creating a frame and creates the first named frame on request',async()=>{
  const frameNames=()=>existsSync(env.PHILBY_FRAMES_DIR)?readdirSync(env.PHILBY_FRAMES_DIR):[];
  try {
    await make();
    const creating=await selector('Choose a frame ID');
    assert.deepEqual(frameNames(),[]);
    await Promise.all([make(),make()]);
    assert.equal((await tmux('list-windows','-t','philby','-F','#{window_name}')).trim(),'+');
    assert.equal((await tmux('display-message','-p','-t','philby:','#{pane_id}')).trim(),creating);
    await tmux('send-keys','-t',creating,'Escape');
    await until(async()=>spawnSync('tmux',['-L',socket,'has-session','-t','philby']).status===1);
    assert.deepEqual(frameNames(),[]);
    await make();
    const naming=await selector('Choose a frame ID');
    await tmux('send-keys','-t',naming,'Bad ID','Enter');
    await until(async()=> (await screenOf(naming)).includes('Frame ID must be'));
    await tmux('send-keys','-t',naming,'C-u','alpha','Enter');
    await until(async()=>!!await running('alpha'));
    assert.deepEqual(frameNames(),['alpha']);
    assert.equal(existsSync(join(env.PHILBY_FRAMES_DIR,'alpha','.state','durable.sqlite')),true);
    await until(async()=> (await tmux('list-windows','-t','philby','-F','#{window_name}')).trim()==='alpha');
  } finally {await make('stop').catch(()=>{});spawnSync('tmux',['-L',socket,'kill-server']);rmSync(directory,{recursive:true,force:true});}
});
test('the selector reopens the saved frame and /stop runs make stop only after confirmation',async()=>{
  let terminal:ReturnType<typeof spawn>|undefined;
  const marker=join(directory,'stop-ran');
  const makefile=join(directory,'record-stop.mk');
  try {
    mkdirSync(directory,{recursive:true});
    writeFileSync(makefile,`stop: record-stop\nrecord-stop:\n\t@echo "$(CURDIR)" >> '${marker}'\n`);
    await run('make',['id=alpha'],undefined,{...env,MAKEFILES:makefile});
    await tmux('send-keys','-t','philby:alpha','hello terminal','Enter');
    await until(async()=> (await screenOf('philby:alpha')).includes('Received: hello terminal'));
    await make('id=worker');
    await request('alpha',{op:'close'});
    await until(async()=> (await tmux('list-windows','-F','#{window_name}')).trim()==='worker');
    terminal=spawn(...terminalCommand(['make','--no-print-directory','id=worker']),{env:{...env,MAKEFILES:makefile,PHILBY_DETACHED:'',TMUX:'',KITTY_WINDOW_ID:undefined,TERM:'xterm-256color'},stdio:['pipe','pipe','pipe']});
    let output='';
    terminal.stdout!.setEncoding('utf8').on('data',chunk=>{output+=chunk;});
    terminal.stderr!.setEncoding('utf8').on('data',chunk=>{output+=chunk;});
    const exited=new Promise<number|null>((resolve,reject)=>{terminal!.once('error',reject);terminal!.once('exit',code=>resolve(code));});
    await until(async()=> (await tmux('list-clients','-F','#{client_name}')).trim()!=='');
    terminal.stdin!.write('\x1b[1;5F');
    const chooser=await selectorByName();
    assert.match(await screenOf(chooser),/alpha[\s\S]*Closed — resume conversation[\s\S]*worker[\s\S]*Open — switch to frame/);
    await tmux('send-keys','-t',chooser,'Down','Enter');
    await until(async()=> (await screenOf('philby:')).includes('Received: hello terminal'));
    assert.equal((await tmux('display-message','-p','#{window_name}')).trim(),'alpha');
    const quit=async()=>{
      await tmux('send-keys','-t','philby:alpha','/stop','Enter');
      await until(async()=>{
        const text=await screenOf('philby:alpha');
        return text.includes('Quit all Philby frames?') && text.includes('[No]') && text.includes('[Yes]');
      });
    };
    await quit();
    await tmux('send-keys','-t','philby:alpha','Escape');
    await until(async()=> (await screenOf('philby:alpha')).includes('Quit cancelled.'));
    await quit();
    await tmux('send-keys','-t','philby:alpha','Enter');
    await until(async()=> (await screenOf('philby:alpha')).includes('Quit cancelled.'));
    assert.deepEqual((await tmux('list-windows','-F','#{window_name}')).trim().split('\n').sort(),['alpha','worker']);
    await quit();
    assert.equal(existsSync(marker),false);
    await tmux('send-keys','-t','philby:alpha','Right','Enter');
    await until(async()=>spawnSync('tmux',['-L',socket,'has-session','-t','philby']).status===1);
    assert.equal(readFileSync(marker,'utf8'),root+'\n');
    terminal.stdin!.end();
    assert.equal(await exited,0,output);
    assert.match(stripVTControlCharacters(output),/start accomplished/);
    assert.equal(await running('alpha'),undefined);
    assert.equal(await running('worker'),undefined);
    assert.equal(existsSync(join(env.PHILBY_FRAMES_DIR,'alpha','.state','durable.sqlite')),true);
    assert.equal(existsSync(join(env.PHILBY_FRAMES_DIR,'worker','.state','durable.sqlite')),true);
  } finally {
    await make('stop').catch(()=>{});
    spawnSync('tmux',['-L',socket,'kill-server']);
    terminal?.stdin?.end();
    terminal?.kill();
    rmSync(directory,{recursive:true,force:true});
  }
});
test('a crashed frame reopens and a retried input is delivered once',async()=>{
  try {
    await make('id=worker');
    const input={op:'input',content:"line one\nline two 'quoted' $HOME",id:'retry-after-crash'};
    await request('worker',input);
    await until(async()=> (await request('worker',{op:'status'})).work.tasks.length===0);
    const {pid}=await request('worker',{op:'status'});
    process.kill(pid,'SIGKILL');
    await until(async()=> (await tmux('display-message','-p','-t','philby:worker','#{pane_dead}')).trim()==='1');
    await make('id=worker');
    await request('worker',input);
    const entries=await request('worker',{op:'capture'});
    const messages=entries.filter((entry:{kind:string})=>entry.kind==='pi.user');
    assert.equal(messages.length,1);
    assert.equal(messages[0].model[0].content,input.content);
    assert.match(JSON.stringify(entries),/Received: line one/);
  } finally {await make('stop').catch(()=>{});spawnSync('tmux',['-L',socket,'kill-server']);rmSync(directory,{recursive:true,force:true});}
});
test('shared edit opens each document once per frame and preserves unsaved Neovim buffers',async()=>{
  const file="Annual Review '$(shell echo expanded)'.md";
  const editorEnv={...env,XDG_CONFIG_HOME:join(directory,'config'),XDG_DATA_HOME:join(directory,'data'),XDG_STATE_HOME:join(directory,'state'),XDG_CACHE_HOME:join(directory,'cache')};
  const edit=async(id:string,path:string)=>JSON.parse(await run('make',['--no-print-directory','-C',join(env.PHILBY_FRAMES_DIR,id),'-f',join(root,'shared','Makefile'),'edit',`FILE=${path}`],undefined,{...editorEnv,PHILBY_FRAME:id}));
  const screen=(pane:string)=>tmux('capture-pane','-p','-J','-t',pane);
  try {
    for(const id of ['author','reviewer']) {
      await run('make',[`id=${id}`],undefined,editorEnv);
      const frame=join(env.PHILBY_FRAMES_DIR,id);
      for(const folder of ['draft','final']) {
        mkdirSync(join(frame,folder));
        writeFileSync(join(frame,folder,file),`${id} ${folder} original\n`);
      }
    }
    const active=async()=>(await tmux('display-message','-p','-t','philby:','#{pane_id}')).trim();
    await assert.rejects(make('-C','shared/panes','edit-file-'+Buffer.from(file).toString('base64url')),/shared edit target with FILE=<path>/);
    const [first,again]=await Promise.all([edit('author',`draft/${file}`),edit('author',`draft/./${file}`)]);
    assert.equal(first.pane,again.pane);
    assert.equal(await active(),first.pane);
    assert.notEqual(first.started,again.started);
    await until(async()=>(await screen(first.pane)).includes('author draft original'));
    await tmux('send-keys','-t',first.pane,'A',' unsaved','Escape');
    await until(async()=>(await screen(first.pane)).includes('author draft original unsaved'));
    const source=join(env.PHILBY_FRAMES_DIR,'author','draft',file);
    assert.equal(readFileSync(source,'utf8'),'author draft original\n');
    symlinkSync(source,join(env.PHILBY_FRAMES_DIR,'author','alias.md'));
    await tmux('select-window','-t','philby:author');
    assert.equal((await edit('author','alias.md')).pane,first.pane);
    assert.equal(await active(),first.pane);
    const other=await edit('author',`final/${file}`);
    const neighbor=await edit('reviewer',`draft/${file}`);
    assert.equal(new Set([first.pane,other.pane,neighbor.pane]).size,3);
    for(const editor of [first,other,neighbor]) {
      assert.equal(editor.name,file);
      assert.equal((await tmux('display-message','-p','-t',editor.pane,'#{window_name}')).trimEnd(),file);
    }
    const panesBin=join(root,'target','release','panes');
    const inventory=JSON.parse(await run(panesBin,['pane-list','author'],undefined,env)) as {name:string;file:string}[];
    assert.deepEqual(inventory.map(item=>item.name),[file,file]);
    assert.deepEqual(inventory.map(item=>item.file).sort(),[source,join(env.PHILBY_FRAMES_DIR,'author','final',file)].map(path=>realpathSync(path)).sort());
    await assert.rejects(run(panesBin,['pane-stop','author'],undefined,{...env,PANE:file}),/Multiple panes/);
    await until(async()=>(await screen(other.pane)).includes('author final original') && (await screen(neighbor.pane)).includes('reviewer draft original'));
    assert.equal(await active(),neighbor.pane);
    assert.ok((await screen(first.pane)).includes('author draft original unsaved'));
    await tmux('send-keys','-t',first.pane,':wq','Enter');
    await until(async()=>readFileSync(source,'utf8')==='author draft original unsaved\n' && (await screen(first.pane)).includes('Press Enter to rerun'));
    const reopened=await Promise.all([edit('author',source),edit('author',source)]);
    assert.ok(reopened.every(editor=>editor.pane===first.pane && !editor.started));
    await until(async()=>{
      const content=await screen(first.pane);
      return content.includes('author draft original unsaved') && !content.includes('Press Enter to rerun');
    });
    await tmux('send-keys','-t',first.pane,':q','Enter');
    await until(async()=>(await screen(first.pane)).includes('Press Enter to rerun'));
    await tmux('send-keys','-t',first.pane,'Enter');
    await until(async()=>(await screen(first.pane)).includes('author draft original unsaved'));
  } finally {
    await make('stop').catch(()=>{});
    spawnSync('tmux',['-L',socket,'kill-server']);
    rmSync(directory,{recursive:true,force:true});
  }
});
const windowNames=async()=>(await tmux('list-windows','-t','philby','-F','#{window_name}')).trim().split('\n');
const waitOrder=(...names:string[])=>until(async()=>(await windowNames()).join(',')===names.join(','));

test('pane output and completed replies promote whole groups before the selector without promoting focus or typing',async()=>{
  const folder=join(env.PHILBY_FRAMES_DIR,'alpha');
  const filters=join(folder,'scripts','pane-activity');
  const seen=join(folder,'filtered-input');
  const start=async(name:string,logging:number)=>JSON.parse(await make('-C','shared','pane-start','id=alpha',`PANE=${name}`,'TARGET=probe',`PANE_LOG=${logging}`));
  try {
    await make('id=alpha');
    mkdirSync(filters,{recursive:true});
    writeFileSync(join(filters,'filtered'),`#!/bin/sh
while IFS= read -r line; do
  printf '%s\\n' "$line" >> '${seen}'
  case "$line" in *important*) echo promote;; esac
done
`,{mode:0o700});
    writeFileSync(join(folder,'Makefile'),`probe:
\t@stty -echo; echo ready; while read -r word; do printf '\\033[32m%s\\033[0m\\n' "$$word"; done
`);
    const filtered=await start('filtered',1);
    await until(async()=>existsSync(seen) && readFileSync(seen,'utf8').includes('ready'));
    const live=await start('live',0);
    await until(async()=>(await screenOf(live.pane)).includes('ready'));
    await waitOrder('alpha','live','filtered');
    await make('id=beta');
    writeFileSync(join(env.PHILBY_FRAMES_DIR,'beta','Makefile'),'probe:\n\t@echo ready; read -r word\n');
    await make('-C','shared','pane-start','id=beta','PANE=watch','TARGET=probe');
    await waitOrder('beta','watch','alpha','live','filtered');
    await tmux('send-keys','-t',live.pane,'first','Enter');
    await waitOrder('alpha','live','filtered','beta','watch');
    await make();
    await selector();
    await make('id=gamma');
    assert.deepEqual(await windowNames(),['alpha','live','filtered','beta','watch','gamma','+']);
    await tmux('select-window','-t','philby:alpha',';','select-window','-t','philby:beta');
    await tmux('send-keys','-t','philby:beta','draft message');
    await until(async()=>(await screenOf('philby:beta')).includes('draft message'));
    assert.deepEqual(await windowNames(),['alpha','live','filtered','beta','watch','gamma','+']);
    await tmux('send-keys','-t','philby:beta','Enter');
    await until(async()=>(await screenOf('philby:beta')).includes('Received: draft message'));
    await waitOrder('beta','watch','alpha','live','filtered','gamma','+');
    await tmux('send-keys','-t',filtered.pane,'noise','Enter');
    const noise='\x1b[32mnoise\x1b[0m\r\n';
    await until(async()=>readFileSync(seen,'utf8').includes(noise) && readFileSync(filtered.log,'utf8').includes(noise));
    assert.deepEqual(await windowNames(),['beta','watch','alpha','live','filtered','gamma','+']);
    await tmux('send-keys','-t',filtered.pane,'important','Enter');
    await waitOrder('alpha','filtered','live','beta','watch','gamma','+');
    const raw=readFileSync(filtered.log,'utf8');
    assert.ok(raw.includes('\x1b[32mimportant\x1b[0m\r\n'));
    assert.doesNotMatch(raw,/promote/);
    await tmux('send-keys','-t',live.pane,'update','Enter');
    await waitOrder('alpha','live','filtered','beta','watch','gamma','+');
    assert.equal(existsSync(join(folder,'panes','live','out.log')),false);
    assert.equal((await tmux('display-message','-p','-t','philby:','#{window_name}')).trim(),'beta');
  } finally {await make('stop').catch(()=>{});spawnSync('tmux',['-L',socket,'kill-server']);rmSync(directory,{recursive:true,force:true});}
});

test('managed panes keep their activity pipe with or without a log file',async()=>{
  const name='logging';
  const command=(op:string,...args:string[])=>make('-C','shared',`pane-${op}`,`id=${name}`,...args);
  const start=(setting:string)=>command('start','PANE=wiki','TARGET=probe',`PANE_LOG=${setting}`);
  try {
    await make(`id=${name}`);
    const folder=join(env.PHILBY_FRAMES_DIR,name);
    writeFileSync(join(folder,'Makefile'),'probe:\n\t@echo probe-output\n');
    await assert.rejects(start('no'),/PANE_LOG/);
    const quiet=JSON.parse(await start('0'));
    await until(async()=> (await screenOf(quiet.pane)).includes('probe-output'));
    assert.equal(quiet.log,null);
    assert.equal((await request(name,{op:'pane-list'}))[0].log,null);
    assert.equal((await tmux('display-message','-p','-t',quiet.pane,'#{pane_pipe}')).trim(),'1');
    assert.equal(existsSync(join(folder,'panes','wiki','out.log')),false);
    await assert.rejects(start('1'),/different logging setting/);
    await command('stop','PANE=wiki');
    const logged=JSON.parse(await start('1'));
    assert.equal((await tmux('display-message','-p','-t',logged.pane,'#{pane_pipe}')).trim(),'1');
    await until(async()=>readFileSync(logged.log,'utf8').includes('probe-output'));
  } finally {await make('stop').catch(()=>{});spawnSync('tmux',['-L',socket,'kill-server']);rmSync(directory,{recursive:true,force:true});}
});
test('frame panes keep operator focus, isolate duplicate names, and retain terminal output across reruns and close',async()=>{
  const activePane=async()=>(await tmux('display-message','-p','-t','philby:','#{pane_id}')).trim();
  const paneCommand=(op:string,owner:string,...args:string[])=>make('-C','shared',`pane-${op}`,`id=${owner}`,...args);
  const start=async(owner:string,name:string,target='interact')=>JSON.parse(await paneCommand('start',owner,`PANE=${name}`,`TARGET=${target}`)) as {pane:string;name:string;log:string;started:boolean};
  const log=(path:string)=>existsSync(path)?readFileSync(path,'utf8'):'';
  let terminal:ReturnType<typeof spawn>|undefined;
  try {
    for(const owner of ['research','review']) {
      await make(`id=${owner}`);
      const cwd=join(env.PHILBY_FRAMES_DIR,owner);
      writeFileSync(join(cwd,'Makefile'),[
        '.PHONY: interact quick',
        'interact:',
        '\t@test -t 0 && test -t 1 && test -t 2',
        '\t@printf "FIRST-%s\\n" "$$PHILBY_FRAME"',
        '\t@printf "STDERR-%s\\n" "$$PHILBY_FRAME" >&2',
        '\t@echo $$$$ > reader.pid; read -r answer && printf "ANSWER-%s\\n" "$$answer"; if [ "$$answer" = second-run ]; then read -r remaining; fi',
        'quick:',
        '\t@printf "IMMEDIATE\\n"',
        '',
      ].join('\n'));
    }
    const review=await activePane();
    const launches=await Promise.all([start('research','monitor'),start('research','monitor')]);
    const monitor=launches[0];
    assert.equal(monitor.pane,launches[1].pane);
    assert.equal(launches.filter(item=>item.started).length,1);
    assert.equal(monitor.log,join(env.PHILBY_FRAMES_DIR,'research','panes','monitor','out.log'));
    await until(async()=>log(monitor.log).includes('STDERR-research'));
    assert.equal(statSync(monitor.log).mode&0o777,0o600);
    assert.equal(statSync(resolve(monitor.log,'..')).mode&0o777,0o700);
    assert.match(log(monitor.log),/FIRST-research/);
    await assert.rejects(start('research','monitor','quick'));
    const quick=await start('research','details','quick');
    await until(async()=>log(quick.log).includes('IMMEDIATE'));
    const other=await start('review','monitor');
    assert.notEqual(monitor.pane,other.pane);
    assert.equal(await activePane(),review);
    await waitOrder('review','monitor','research','details','monitor');
    assert.equal((await tmux('display-message','-p','-t',review,'#{@philby_frame} #{@philby_agent}')).trim(),`review ${review}`);
    assert.equal((await tmux('display-message','-p','-t',monitor.pane,'#{@philby_frame} #{@philby_pane}')).trim(),'research monitor');
    for(const format of ['window-status-format','window-status-current-format']) {
      const label=(pane:string)=>tmux('display-message','-p','-t',pane,`#{E:${format}}`);
      assert.match(await label(review),/fg=#4FC1FF.*📡.*review/i);
      assert.match(await label(monitor.pane),/fg=#C3A6FF.*🖥.*monitor/i);
    }
    await tmux('set-option','-w','-t',review,'@philby_working','1');
    for(const format of ['window-status-format','window-status-current-format']) {
      const label=(pane:string)=>tmux('display-message','-p','-t',pane,`#{E:${format}}`);
      assert.match(await label(review),/fg=#4FC1FF.*🕵.*review/i);
    }
    await tmux('set-option','-wu','-t',review,'@philby_working');
    for(const format of ['window-status-format','window-status-current-format']) {
      const label=(pane:string)=>tmux('display-message','-p','-t',pane,`#{E:${format}}`);
      assert.match(await label(review),/fg=#4FC1FF.*📡.*review/i);
    }
    await until(async()=>log(other.log).includes('FIRST-review'));
    await tmux('select-pane','-t',monitor.pane,'-T','a program changed its title');
    assert.equal((await tmux('display-message','-p','-t',monitor.pane,'#{window_name}')).trim(),'monitor');
    assert.deepEqual((await request('research',{op:'pane-list'})).map((item:{name:string})=>item.name).sort(),['details','monitor']);
    await make('id=research');
    terminal=spawn(...terminalCommand(['tmux','-L',socket,'attach-session','-t','philby']),{env:{...env,TMUX:'',TERM:'xterm-256color'},stdio:['pipe','ignore','inherit']});
    await until(async()=> (await tmux('list-clients','-F','#{client_name}')).trim()!=='');
    const research=await activePane();
    assert.deepEqual(await windowNames(),['review','monitor','research','details','monitor']);
    terminal.stdin!.write('\x1b[1;5F');
    await until(async()=>await activePane()===quick.pane);
    terminal.stdin!.write('\x1b[1;5H');
    await until(async()=>await activePane()===research);
    terminal.stdin!.write('\x1b[1;5F\x1b[1;5F');
    await until(async()=>await activePane()===monitor.pane);
    await tmux('send-keys','-t',monitor.pane,'first-run','Enter');
    await until(async()=>log(monitor.log).includes('ANSWER-first-run'));
    await waitOrder('research','monitor','details','review','monitor');
    await until(async()=>/enter.*(?:restart|rerun|run again)/i.test(await tmux('capture-pane','-p','-t',monitor.pane)));
    await tmux('send-keys','-t',monitor.pane,'Enter');
    await until(async()=>log(monitor.log).split('FIRST-research').length===3);
    await tmux('send-keys','-t',monitor.pane,'second-run','Enter');
    await until(async()=>log(monitor.log).includes('ANSWER-second-run'));
    assert.doesNotMatch(JSON.stringify(await request('research',{op:'capture',all:true})),/FIRST-research|ANSWER-first-run|ANSWER-second-run/);
    await tmux('set-option','-p','-t',quick.pane,'@philby_pane','details',';',
      'set-option','-p','-t',quick.pane,'@philby_view',quick.pane,';',
      'join-pane','-dv','-s',quick.pane,'-t',research);
    assert.deepEqual(JSON.parse(await paneCommand('stop','research','PANE=details')),{stopped:true});
    assert.equal((await tmux('show-options','-wqv','-t',research,'@philby_agent')).trim(),research);
    assert.deepEqual(await windowNames(),['research','monitor','review','monitor']);
    assert.match(log(quick.log),/IMMEDIATE/);
    const reader=Number(readFileSync(join(env.PHILBY_FRAMES_DIR,'research','reader.pid'),'utf8'));
    const panesBeforeReset=await request('research',{op:'pane-list'});
    await request('research',{op:'new'});
    assert.deepEqual(await request('research',{op:'pane-list'}),panesBeforeReset);
    process.kill(reader,0);
    await request('research',{op:'close'});
    await until(async()=>(await windowNames()).join(',')==='review,monitor');
    assert.throws(()=>process.kill(reader,0),{code:'ESRCH'});
    const retained=log(monitor.log);
    assert.match(retained,/ANSWER-first-run[\s\S]*ANSWER-second-run/);
    await make('id=research');
    assert.equal(log(monitor.log),retained);
    assert.deepEqual(await windowNames(),['review','monitor','research']);
    assert.deepEqual(await request('research',{op:'pane-list'}),[]);
    assert.equal((await request('review',{op:'pane-list'}))[0].name,'monitor');
    const otherReader=Number(readFileSync(join(env.PHILBY_FRAMES_DIR,'review','reader.pid'),'utf8'));
    process.kill(otherReader,0);
    await tmux('kill-window','-t',review);
    await until(async()=>(await windowNames()).join(',')==='research');
    assert.throws(()=>process.kill(otherReader,0),{code:'ESRCH'});
    assert.match(log(other.log),/FIRST-review/);
  } finally {
    await make('stop').catch(()=>{});
    spawnSync('tmux',['-L',socket,'kill-server']);
    terminal?.stdin?.end();
    terminal?.kill();
    rmSync(directory,{recursive:true,force:true});
  }
});

test('native Ctrl-C confirms the selected pane or frame, including retained failed windows',async()=>{
  let terminal:ReturnType<typeof spawn>|undefined;
  let display='';
  const screen=()=>stripVTControlCharacters(display).replace(/\s/g,'');
  const viewIds=async()=>(await tmux('list-panes','-a','-F','#{pane_id}')).trim().split('\n');
  const start=async(owner:string,name:string,target='listen')=>{
    const result=await make('-C','shared','pane-start',`id=${owner}`,`PANE=${name}`,`TARGET=${target}`);
    return JSON.parse(result) as {pane:string;log:string};
  };
  const prompt=async(pane:string,title:string)=>{
    await tmux('select-window','-t',pane);
    display='';
    terminal!.stdin!.write('\x03');
    await until(async()=>screen().includes(title.replace(/\s/g,'')));
  };
  const key=async(value:string)=>{
    display='';
    terminal!.stdin!.write(value);
    await until(async()=>display.length>0);
  };
  const confirm=async(pane:string,title:string)=>{
    await prompt(pane,title);
    await key('\x1b[C');
    terminal!.stdin!.write('\r');
  };
  try {
    for(const owner of ['owner','neighbor']) {
      const dir=join(env.PHILBY_FRAMES_DIR,owner);
      await make(`id=${owner}`);
      writeFileSync(join(dir,'Makefile'),[
        'listen:',
        '\t@echo ready; while read -r word; do echo "ack-$$word"; done',
        'fail:',
        '\t@exit 17',
        '',
      ].join('\n'));
    }
    const owner=(await tmux('display-message','-p','-t','philby:owner','#{pane_id}')).trim();
    const neighbor=(await tmux('display-message','-p','-t','philby:neighbor','#{pane_id}')).trim();
    const watch=await start('owner','watch');
    const remaining=await start('owner','remaining');
    const failed=await start('neighbor','failed','fail');
    terminal=spawn(...terminalCommand(['tmux','-L',socket,'attach-session','-t','philby']),{env:{...env,TMUX:'',TERM:'xterm-256color'},stdio:['pipe','pipe','inherit']});
    terminal.stdout!.setEncoding('utf8').on('data',chunk=>{display=(display+chunk).slice(-65536);});
    await until(async()=>(await tmux('list-clients','-F','#{client_name}')).trim()!=='');
    for(const [index,keys] of [['\r'],['\x1b[C','\x1b[D','\r'],['\x1b']].entries()) {
      await prompt(watch.pane,'Kill pane watch?');
      for(const input of keys) await key(input);
      await until(async()=>screen().includes('ready'));
      terminal.stdin!.write(`probe${index}\r`);
      await until(async()=>readFileSync(watch.log,'utf8').includes(`ack-probe${index}`));
    }
    const split=(await tmux('split-window','-dP','-F','#{pane_id}','-t',watch.pane,'sleep','120')).trim();
    await confirm(watch.pane,'Kill pane watch?');
    await until(async()=>!(await viewIds()).includes(watch.pane));
    assert.ok((await viewIds()).includes(split));
    await tmux('kill-pane','-t',split);
    assert.ok((await viewIds()).includes(remaining.pane));
    await prompt(owner,'Kill frame owner and its panes?');
    await key('\r');
    await until(async()=>screen().includes('owner'));
    assert.ok((await viewIds()).includes(owner));
    await confirm(owner,'Kill frame owner and its panes?');
    await until(async()=>!(await viewIds()).includes(owner));
    assert.deepEqual((await viewIds()).sort(),[neighbor,failed.pane].sort());
    await until(async()=>(await tmux('capture-pane','-p','-t',failed.pane)).includes('Press Enter'));
    process.kill(Number(await tmux('display-message','-p','-t',failed.pane,'#{pane_pid}')),'SIGKILL');
    await until(async()=>(await tmux('display-message','-p','-t',failed.pane,'#{pane_dead}')).trim()==='1');
    await confirm(failed.pane,'Kill pane failed?');
    await until(async()=>!(await viewIds()).includes(failed.pane));
    const service=async(name:string,command:string[])=>JSON.parse(await run(process.execPath,['--input-type=module','-e',`import {openService} from './dist/tmux/index.js';console.log(JSON.stringify(openService(${JSON.stringify(name)},${JSON.stringify(command)},process.cwd())))`])).pane as string;
    const chrome=await service('chrome',['sleep','120']);
    const firefox=await service('firefox',['sh','-c','exit 1']);
    await until(async()=>(await tmux('display-message','-p','-t',firefox,'#{pane_dead}')).trim()==='1');
    await prompt(firefox,'Kill pane firefox?');
    await key('\r');
    assert.ok((await viewIds()).includes(firefox));
    await confirm(firefox,'Kill pane firefox?');
    await until(async()=>!(await viewIds()).includes(firefox));
    assert.ok((await viewIds()).includes(chrome));
    await prompt(chrome,'Kill pane chrome?');
    terminal.stdin!.write('\x03');
    await until(async()=>!(await viewIds()).includes(chrome));
    const orphan=await start('neighbor','orphan');
    const shell=(await tmux('new-window','-dP','-F','#{pane_id}','-t','philby:','-n','shell','sleep','120')).trim();
    const status=await request('neighbor',{op:'status'});
    process.kill(status.pid,'SIGKILL');
    await until(async()=>(await tmux('display-message','-p','-t',neighbor,'#{pane_dead}')).trim()==='1');
    await confirm(neighbor,'Kill frame neighbor and its panes?');
    await until(async()=>(await viewIds()).join(',')===shell);
    assert.ok(existsSync(orphan.log));
    assert.equal(await running('neighbor'),undefined);
    assert.equal(existsSync(join(env.PHILBY_FRAMES_DIR,'neighbor','.state','durable.sqlite')),true);
  } finally {
    await make('stop').catch(()=>{});
    spawnSync('tmux',['-L',socket,'kill-server']);
    terminal?.stdin?.end();
    terminal?.kill();
    rmSync(directory,{recursive:true,force:true});
  }
});

test('native model shortlist toggles all models, cancels locally and preserves selected model and history',async()=>{
  const project=join(directory,'picker-root');
  const agent=join(project,'.pi','agent');
  mkdirSync(agent,{recursive:true});
  for(const name of ['.env.schema','AGENTS.md','FRAME.md','shared','tmux']) symlinkSync(join(root,name),join(project,name));
  writeFileSync(join(agent,'settings.json'),JSON.stringify({enabledModels:['test/test']}));
  const environment={...env,PHILBY_ROOT:project};
  const make=(...args:string[])=>run('make',['--no-print-directory',...args],undefined,environment);
  const screen=()=>tmux('capture-pane','-p','-t','philby:alpha');
  const picker=async()=>{
    await tmux('send-keys','-t','philby:alpha','/model','Enter');
    await until(async()=> (await screen()).includes('Choose a model'));
    assert.match(await screen(),/Scope: all \| scoped/);
  };
  try {
    await make('id=alpha');
    await until(async()=> /^alpha\s+test\s+ready/m.test(await screen()));
    await tmux('send-keys','-t','philby:alpha','before model selection','Enter');
    await until(async()=> (await screen()).includes('Received: before model selection'));
    const before=await request('alpha',{op:'capture'});
    await picker();
    assert.match(await screen(),/→ ✓ test\s/);
    assert.doesNotMatch(await screen(),/test-alternate/);
    await tmux('send-keys','-t','philby:alpha','Down','Escape');
    await until(async()=> (await screen()).includes('Model selection cancelled.'));
    assert.match(await screen(),/^alpha\s+test\s+ready/m);
    await picker();
    await tmux('send-keys','-t','philby:alpha','test/test-alternate');
    await until(async()=> (await screen()).includes('No matching models'));
    await tmux('send-keys','-t','philby:alpha','Tab');
    await until(async()=> /→\s+test-alternate/.test(await screen()));
    await tmux('send-keys','-t','philby:alpha','Enter');
    await until(async()=> (await screen()).includes('Model set to test-alternate'));
    assert.match(await screen(),/^alpha\s+test-alternate\s+ready/m);
    assert.deepEqual(await request('alpha',{op:'capture'}),before);
    await request('alpha',{op:'close'});
    await make('id=alpha');
    await until(async()=> /^alpha\s+test-alternate\s+ready/m.test(await screen()));
    await picker();
    await tmux('send-keys','-t','philby:alpha','Tab');
    await until(async()=> /→ ✓ test-alternate/.test(await screen()));
    await tmux('send-keys','-t','philby:alpha','Enter');
    await until(async()=> (await screen()).includes('Model set to test-alternate'));
    await tmux('send-keys','-t','philby:alpha','after model selection','Enter');
    await until(async()=> (await screen()).includes('Received: after model selection'));
    const after=await request('alpha',{op:'capture'});
    assert.deepEqual(after.slice(0,before.length),before);
    assert.equal(after.filter((entry:any)=>entry.kind==='pi.user').length,2);
    assert.doesNotMatch(JSON.stringify(after.filter((entry:any)=>entry.kind==='pi.user')),/\/model/);
  } finally {await make('stop').catch(()=>{});spawnSync('tmux',['-L',socket,'kill-server']);rmSync(directory,{recursive:true,force:true});}
});

test('removed commands are absent and rejected while ordinary input remains available',async()=>{
  const screen=()=>tmux('capture-pane','-p','-t','philby:quiet');
  const command=(text:string)=>tmux('send-keys','-t','philby:quiet','C-u',text,'Enter');
  try {
    await make('id=quiet');
    await until(async()=> /^quiet\s+test\s+ready/m.test(await screen()));
    assert.doesNotMatch(await screen(),/\/help|\/save|\/memory|\/plan|\/tools|\/steer|\/updates/);
    for(const text of ['/quit','/help','/save notes blocked','/memory','/plan on','/tools','/steer blocked steer','/updates','/send quiet blocked input','/report quiet blocked report']) {
      await command(text);
      await until(async()=> (await screen()).includes(`Unknown command: ${text.split(' ')[0]}`));
    }
    await command('ordinary input still works');
    await until(async()=> (await screen()).includes('Received: ordinary input still works'));
    assert.doesNotMatch(JSON.stringify(await request('quiet',{op:'capture'})),/blocked input|blocked report|blocked steer/);
    await until(async()=> /^quiet\s+test\s+ready/m.test(await screen()));
    assert.equal(existsSync(join(env.PHILBY_FRAMES_DIR,'quiet','.state','app.sqlite')),false);
  } finally {await make('stop').catch(()=>{});spawnSync('tmux',['-L',socket,'kill-server']);rmSync(directory,{recursive:true,force:true});}
});

test('new turns do not replay cleared tmux scrollback',async()=>{
  const pane='philby:turns';
  const history=()=>tmux('capture-pane','-p','-S','-','-t',pane);
  const turn=async(text:string)=>{
    await tmux('send-keys','-t',pane,text,'Enter');
    await until(async()=> (await screenOf(pane)).includes(`Received: ${text}`) && !(await tmux('display-message','-p','-t',pane,'#{@philby_working}')).trim());
  };
  try {
    await make('id=turns');
    await tmux('resize-window','-t',pane,'-x','80','-y','14');
    await turn('old message');
    await turn('second');
    await turn('third');
    assert.match(await history(),/old message/);
    await tmux('clear-history','-t',pane);
    assert.doesNotMatch(await history(),/old message/);
    await turn('next');
    assert.doesNotMatch(await history(),/old message/);
  } finally {await make('stop').catch(()=>{});spawnSync('tmux',['-L',socket,'kill-server']);rmSync(directory,{recursive:true,force:true});}
});

test('/new clears the old conversation from the terminal',async()=>{
  const screen=()=>screenOf('philby:sessions');
  const command=(value:string)=>tmux('send-keys','-t','philby:sessions',value,'Enter');
  try {
    await make('id=sessions');
    await command('before fresh context');
    await until(async()=> (await screen()).includes('Received: before fresh context'));
    await command('/new');
    await until(async()=>{
      const text=await screen();
      return text.includes('Fresh session started') && !/before fresh context/.test(text);
    });
    await command('after fresh context');
    await until(async()=> (await screen()).includes('Received: after fresh context'));
  } finally {await make('stop').catch(()=>{});spawnSync('tmux',['-L',socket,'kill-server']);rmSync(directory,{recursive:true,force:true});}
});

async function disposeScribe(sandbox:string,frameEnv:NodeJS.ProcessEnv) {
  try {await cli('stop',undefined,frameEnv);}
  finally {
    spawnSync('tmux',['-L',socket,'kill-server']);
    rmSync(sandbox,{recursive:true,force:true});
  }
}

test('transcription pane is unique to its frame and flushes on pane and frame close',async()=>{
  const sandbox=mkdtempSync(join(tmpdir(),'philby-transcript-'));
  const fixtureRoot=join(sandbox,'root'),shared=join(fixtureRoot,'shared'),dist=join(fixtureRoot,'dist');
  const frameEnv={...env,PHILBY_ROOT:fixtureRoot,PHILBY_FRAMES_DIR:join(sandbox,'frames')};
  const command=(...args:string[])=>run('make',['--no-print-directory',...args],undefined,frameEnv);
  const paneList=async()=>JSON.parse(await run(join(root,'target','release','panes'),['pane-list','scribe'],undefined,frameEnv));
  const file=join(frameEnv.PHILBY_FRAMES_DIR,'scribe','transcript.txt');
  mkdirSync(join(shared,'transcribe'),{recursive:true});mkdirSync(dist);
  symlinkSync(join(root,'target'),join(fixtureRoot,'target'));
  for(const entry of readdirSync(join(root,'shared')).filter(name=>name!=='transcribe' && name!=='platform.mk')) {
    if(entry==='frame') cpSync(join(root,'shared',entry),join(shared,entry),{recursive:true});
    else symlinkSync(join(root,'shared',entry),join(shared,entry));
  }
  for(const entry of ['tmux','AGENTS.md','FRAME.md','.env.schema']) symlinkSync(join(root,entry),join(fixtureRoot,entry));
  symlinkSync(join(root,'dist','src'),join(dist,'src'));
  writeFileSync(join(fixtureRoot,'Makefile'),'build:; @:\n');
  writeFileSync(join(shared,'platform.mk'),'PHILBY_PLATFORM := Darwin\n');
  writeFileSync(join(shared,'transcribe','Makefile'),'build:; @:\n');
  writeFileSync(join(dist,'transcribe'),'#!/bin/sh\nset -eu\necho ready >> transcript.txt\nread -r stop\nsleep 0.2\necho final >> transcript.txt\n',{mode:0o700});
  const start=async()=>JSON.parse(await command('-C',shared,'listen','id=scribe'));
  try {
    await cli('open','scribe',frameEnv);
    const first=await start();
    await until(async()=>existsSync(file));
    assert.deepEqual([first.started,(await start()).started],[true,false]);
    await command('-C',shared,'pane-stop','PANE=listen','id=scribe');
    assert.equal(readFileSync(file,'utf8'),'ready\nfinal\n');
    assert.deepEqual(await paneList(),[]);
    const second=await start();
    assert.notEqual(second.pane,first.pane);
    await until(async()=>readFileSync(file,'utf8').endsWith('ready\n'));
    await tmux('send-keys','-t','philby:scribe','/close','Enter');
    await until(async()=>readFileSync(file,'utf8')==='ready\nfinal\nready\nfinal\n');
  } finally {await disposeScribe(sandbox,frameEnv);}
});

test('/listen, /git and /wiki start panes from the TUI and record them for the agent',async()=>{
  const sandbox=mkdtempSync(join(tmpdir(),'philby-cmd-panes-'));
  const fixtureRoot=join(sandbox,'root'),shared=join(fixtureRoot,'shared'),dist=join(fixtureRoot,'dist');
  const frameEnv={...env,PHILBY_ROOT:fixtureRoot,PHILBY_FRAMES_DIR:join(sandbox,'frames')};
  const command=(...args:string[])=>run('make',['--no-print-directory',...args],undefined,frameEnv);
  const paneList=async()=>JSON.parse(await run(join(root,'target','release','panes'),['pane-list','scribe'],undefined,frameEnv)) as {name:string;pane:string;target:string;source:string;log:string|null}[];
  const frameDir=join(frameEnv.PHILBY_FRAMES_DIR,'scribe');
  const file=join(frameDir,'transcript.txt');
  const screen=()=>screenOf('philby:scribe');
  mkdirSync(join(shared,'transcribe'),{recursive:true});mkdirSync(join(shared,'panes'),{recursive:true});mkdirSync(dist);
  symlinkSync(join(root,'target'),join(fixtureRoot,'target'));
  for(const entry of readdirSync(join(root,'shared')).filter(name=>name!=='transcribe' && name!=='panes')) {
    if(entry==='frame') cpSync(join(root,'shared',entry),join(shared,entry),{recursive:true});
    else symlinkSync(join(root,'shared',entry),join(shared,entry));
  }
  for(const entry of ['tmux','AGENTS.md','FRAME.md','.env.schema']) symlinkSync(join(root,entry),join(fixtureRoot,entry));
  symlinkSync(join(root,'dist','src'),join(dist,'src'));
  writeFileSync(join(fixtureRoot,'Makefile'),'build:; @:\n');
  writeFileSync(join(shared,'transcribe','Makefile'),'build:; @:\n');
  writeFileSync(join(shared,'panes','Makefile'),[
    `ROOT := ${fixtureRoot}`,
    '.PHONY: listen-record git-view wiki-pane-view keys-view',
    'listen-record:',
    '\t@exec "$(ROOT)/dist/transcribe"',
    'git-view:',
    '\t@echo ready >> git.txt; read -r stop',
    'wiki-pane-view:',
    '\t@echo ready >> wiki.txt; read -r stop',
    'keys-view:',
    '\t@echo ready >> keys.txt; read -r stop',
    '',
  ].join('\n'));
  writeFileSync(join(dist,'transcribe'),'#!/bin/sh\nset -eu\necho ready >> transcript.txt\nread -r stop\nsleep 0.2\necho final >> transcript.txt\n',{mode:0o700});
  try {
    await cli('open','scribe',frameEnv);
    await until(async()=>{
      const text=await screen();
      return text.includes('/keys') && text.includes('/listen') && text.includes('/git') && text.includes('/wiki');
    });
    for(const name of ['keys','listen','git','wiki']) {
      await tmux('send-keys','-t','philby:scribe','C-u',`/${name} extra`,'Enter');
      await until(async()=>(await screen()).includes(`/${name} takes no arguments; got: extra`));
    }
    await tmux('send-keys','-t','philby:scribe','C-u','/toString','Enter');
    await until(async()=>(await screen()).includes('Unknown command: /toString'));
    assert.deepEqual(await paneList(),[]);

    const panes=paneList;
    const paneBy=(name:string)=>panes().then(list=>list.find(item=>item.name===name)!);

    await tmux('send-keys','-t','philby:scribe','C-u','/listen','Enter');
    await until(async()=>existsSync(file));
    const listen=await paneBy('listen');
    assert.equal(listen.target,'listen-record');
    assert.ok(listen.log);
    await until(async()=>{
      const text=await screen();
      return text.includes(`Started listen in pane ${listen.pane}.`) && text.includes('User ran /listen.');
    });

    assert.equal(existsSync(join(frameDir,'.git')),false);
    await tmux('send-keys','-t','philby:scribe','/git','Enter');
    await until(async()=>existsSync(join(frameDir,'git.txt')));
    assert.equal(existsSync(join(frameDir,'.git')),false);
    const git=await paneBy('git');
    assert.equal(git.target,'git-view');
    assert.equal(git.log,null);
    assert.equal(existsSync(join(frameDir,'panes','git','out.log')),false);
    await until(async()=>(await tmux('display-message','-p','-t','philby:','#{pane_id}')).trim()===git.pane);
    await until(async()=>(await screen()).includes(`Started git in pane ${git.pane}.`));

    await tmux('send-keys','-t','philby:scribe','/wiki','Enter');
    await until(async()=>existsSync(join(frameDir,'wiki.txt')));
    const wiki=await paneBy('wiki');
    assert.equal(wiki.target,'wiki-pane-view');
    assert.equal(wiki.log,null);
    assert.equal(existsSync(join(frameDir,'panes','wiki','out.log')),false);
    await until(async()=>(await screen()).includes(`Started wiki in pane ${wiki.pane}.`));

    await tmux('send-keys','-t','philby:scribe','/keys','Enter');
    await until(async()=>existsSync(join(frameDir,'keys.txt')));
    const keys=await paneBy('keys');
    assert.equal(keys.target,'keys-view');
    assert.equal(keys.log,null);
    assert.equal(existsSync(join(frameDir,'panes','keys','out.log')),false);
    await until(async()=>(await tmux('display-message','-p','-t','philby:','#{pane_id}')).trim()===keys.pane);
    await until(async()=>(await screen()).includes(`Started keys in pane ${keys.pane}.`));

    assert.doesNotMatch(await screen(),/Received:/);

    for(const [name,pane] of [['keys',keys],['listen',listen],['git',git],['wiki',wiki]] as const) {
      await tmux('send-keys','-t','philby:scribe',`/${name}`,'Enter');
      await until(async()=>(await screen()).includes(`${name} already running in pane ${pane.pane}.`));
    }
    assert.equal((await panes()).length,4);
    assert.equal(JSON.parse(await command('-C',shared,'keys','id=scribe')).started,false);
    assert.equal(JSON.parse(await command('-C',shared,'git','id=scribe')).started,false);
    assert.equal(JSON.parse(await command('-C',shared,'wiki-pane','id=scribe')).started,false);

    await tmux('send-keys','-t',keys.pane,'stop','Enter');
    await tmux('send-keys','-t',git.pane,'stop','Enter');
    await until(async()=>(await panes()).length===2);
    assert.deepEqual((await panes()).map(item=>item.name).sort(),['listen','wiki']);

    await tmux('send-keys','-t','philby:scribe','summarise the meeting','Enter');
    await until(async()=>(await screen()).includes('Received: summarise the meeting'));
    const history=await run(join(root,'target','release','panes'),['history'],undefined,{...frameEnv,id:'scribe'});
    assert.match(history,/\[#\d+ \d{4}-\d{2}-\d{2} \d{2}:\d{2} command\]\nUser ran \/listen\. Pane listen/);
    assert.doesNotMatch(history,/User ran \/git/);
    assert.doesNotMatch(history,/User ran \/keys/);
    assert.match(history,/User ran \/wiki\. Pane wiki/);
    assert.match(history,/Pane listen .* is already running/);
    assert.match(history,/Pane wiki .* is already running/);
    assert.ok(history.includes(listen.log!));

    await tmux('send-keys','-t','philby:scribe','/close','Enter');
    await until(async()=>readFileSync(file,'utf8')==='ready\nfinal\n');
  } finally {await disposeScribe(sandbox,frameEnv);}
});

test('/git initializes the frame repo, reflects dirty and clean status, closes on exit and records commits',async()=>{
  const sandbox=mkdtempSync(join(tmpdir(),'philby-git-view-'));
  const binDir=join(sandbox,'bin');
  mkdirSync(binDir,{recursive:true});
  writeFileSync(join(binDir,'lazygit'),[
    '#!/bin/sh',
    'set -eu',
    'echo ready >> "$PWD/panes-git-ready.tmp"',
    'rm -f "$PWD/panes-git-ready.tmp"',
    'read -r action',
    'if [ "$action" = "commit" ]; then',
    '  git -c user.name=Operator -c user.email=op@example.com add -A',
    '  git -c user.name=Operator -c user.email=op@example.com commit -q -m "Establish frame scope"',
    '  read -r finish',
    'fi',
    '',
  ].join('\n'),{mode:0o755});
  const frameEnv={...env,PHILBY_FRAMES_DIR:join(sandbox,'frames'),PATH:`${binDir}:${process.env.PATH || ''}`};
  const frameDir=join(frameEnv.PHILBY_FRAMES_DIR,'scribe');
  const paneList=async()=>JSON.parse(await run(join(root,'target','release','panes'),['pane-list','scribe'],undefined,frameEnv)) as {name:string;pane:string;target:string;source:string;log:string|null}[];
  const activePane=async()=>(await tmux('display-message','-p','-t','philby:','#{pane_id}')).trim();
  const statusLabel=(pane:string)=>tmux('display-message','-p','-t',pane,'#{E:window-status-format}');
  const screen=()=>screenOf('philby:scribe');
  try {
    await cli('open','scribe',frameEnv);
    await until(async()=>(await screen()).includes('/git'));
    const scribePane=await activePane();
    assert.equal(existsSync(join(frameDir,'.git')),false);

    await tmux('send-keys','-t','philby:scribe','/git','Enter');
    await until(async()=>(await paneList()).length===1);
    await until(async()=>existsSync(join(frameDir,'.git')));
    const firstGit=(await paneList())[0];
    await until(async()=>await activePane()===firstGit.pane);
    await until(async()=>/fg=#C3A6FF.*🔀 git/.test(await statusLabel(firstGit.pane)));

    await tmux('send-keys','-t',firstGit.pane,'quit','Enter');
    await until(async()=>(await paneList()).length===0);
    await until(async()=>await activePane()===scribePane);
    const emptyHistory=await run(join(root,'target','release','panes'),['history'],undefined,{...frameEnv,id:'scribe'});
    assert.doesNotMatch(emptyHistory,/\/git/);

    await tmux('send-keys','-t','philby:scribe','/git','Enter');
    await until(async()=>(await paneList()).length===1);
    const secondGit=(await paneList())[0];
    await until(async()=>await activePane()===secondGit.pane);
    await until(async()=>/fg=#C3A6FF.*🔀 git/.test(await statusLabel(secondGit.pane)));

    await tmux('send-keys','-t',secondGit.pane,'commit','Enter');
    await until(async()=>/fg=#C3A6FF.*🌿 git/.test(await statusLabel(secondGit.pane)));

    await tmux('send-keys','-t',secondGit.pane,'done','Enter');
    await until(async()=>(await paneList()).length===0);
    await until(async()=>await activePane()===scribePane);
    await until(async()=>(await screen()).includes('Establish frame scope'));
    const history=await run(join(root,'target','release','panes'),['history'],undefined,{...frameEnv,id:'scribe'});
    assert.match(history,/User committed in \/git: [0-9a-f]+ Establish frame scope/);

    await tmux('send-keys','-t','philby:scribe','/close','Enter');
  } finally {await disposeScribe(sandbox,frameEnv);}
});

test('/git shows a repository picker when CODE_TARGET is configured and launches the chosen repository',async()=>{
  const sandbox=mkdtempSync(join(tmpdir(),'philby-git-picker-'));
  const binDir=join(sandbox,'bin');
  const targetRepo=join(sandbox,'target-repo');
  mkdirSync(binDir,{recursive:true});
  mkdirSync(targetRepo,{recursive:true});
  spawnSync('git',['init','--quiet'],{cwd:targetRepo});
  writeFileSync(join(targetRepo,'app.ts'),'export const v = 1;\n');
  const CanonicalTarget=realpathSync(targetRepo);
  writeFileSync(join(binDir,'lazygit'),[
    '#!/bin/sh',
    'set -eu',
    'pwd > "$1"',
    'read -r action',
    'if [ "$action" = "commit" ]; then',
    '  git -c user.name=Operator -c user.email=op@example.com add -A',
    '  git -c user.name=Operator -c user.email=op@example.com commit -q -m "Fix target bug"',
    'fi',
    '',
  ].join('\n').replace('"$1"',`'${join(sandbox,'launched-cwd.txt')}'`),{mode:0o755});
  const frameEnv={...env,PHILBY_FRAMES_DIR:join(sandbox,'frames'),PATH:`${binDir}:${process.env.PATH || ''}`};
  const frameDir=join(frameEnv.PHILBY_FRAMES_DIR,'scribe');
  const launchedFile=join(sandbox,'launched-cwd.txt');
  const paneList=async()=>JSON.parse(await run(join(root,'target','release','panes'),['pane-list','scribe'],undefined,frameEnv)) as {name:string;pane:string}[];
  const activePane=async()=>(await tmux('display-message','-p','-t','philby:','#{pane_id}')).trim();
  const screen=()=>screenOf('philby:scribe');
  try {
    await cli('open','scribe',frameEnv);
    await until(async()=>(await screen()).includes('/git'));
    const scribePane=await activePane();
    writeFileSync(join(frameDir,'.env'),`CODE_TARGET=${targetRepo}\n`);
    await tmux('send-keys','-t','philby:scribe','/new','Enter');
    await until(async()=>(await screen()).includes('Fresh session started.'));

    await tmux('send-keys','-t','philby:scribe','/git','Enter');
    await until(async()=>(await paneList()).length===1);
    const cancelPane=(await paneList())[0].pane;
    await until(async()=>{
      const text=await screenOf(cancelPane);
      return text.includes('Open Git repository') && text.includes('[Frame: scribe]') && text.includes('[Code target:');
    });
    await tmux('send-keys','-t',cancelPane,'Escape');
    await until(async()=>(await paneList()).length===0);
    await until(async()=>await activePane()===scribePane);
    assert.equal(existsSync(join(frameDir,'.git')),false);
    assert.equal(existsSync(launchedFile),false);

    await tmux('send-keys','-t','philby:scribe','/git','Enter');
    await until(async()=>(await paneList()).length===1);
    const targetPane=(await paneList())[0].pane;
    await until(async()=>(await screenOf(targetPane)).includes('Open Git repository'));
    await tmux('send-keys','-t',targetPane,'Down','Enter');
    await until(async()=>existsSync(launchedFile));
    assert.equal(realpathSync(readFileSync(launchedFile,'utf8').trim()),CanonicalTarget);
    assert.equal(existsSync(join(frameDir,'.git')),false);
    await tmux('send-keys','-t',targetPane,'commit','Enter');
    await until(async()=>(await paneList()).length===0);
    await until(async()=>await activePane()===scribePane);
    const history=await run(join(root,'target','release','panes'),['history'],undefined,{...frameEnv,id:'scribe'});
    assert.match(history,new RegExp(`User committed in /git \\(${CanonicalTarget.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}\\): [0-9a-f]+ Fix target bug`));

    rmSync(launchedFile,{force:true});
    await tmux('send-keys','-t','philby:scribe','/git','Enter');
    await until(async()=>(await paneList()).length===1);
    const frameRepoPane=(await paneList())[0].pane;
    await until(async()=>(await screenOf(frameRepoPane)).includes('Open Git repository'));
    await tmux('send-keys','-t',frameRepoPane,'Enter');
    await until(async()=>existsSync(launchedFile));
    assert.equal(realpathSync(readFileSync(launchedFile,'utf8').trim()),realpathSync(frameDir));
    assert.equal(existsSync(join(frameDir,'.git')),true);
    await tmux('send-keys','-t',frameRepoPane,'quit','Enter');
    await until(async()=>(await paneList()).length===0);

    await tmux('send-keys','-t','philby:scribe','/close','Enter');
  } finally {await disposeScribe(sandbox,frameEnv);}
});

test('/keys opens the shared keys and tutorial TUI, switches views, and closes cleanly back to the frame',async()=>{
  const sandbox=mkdtempSync(join(tmpdir(),'philby-keys-view-'));
  const frameEnv={...env,PHILBY_FRAMES_DIR:join(sandbox,'frames')};
  const paneList=async()=>JSON.parse(await run(join(root,'target','release','panes'),['pane-list','scribe'],undefined,frameEnv)) as {name:string;pane:string;target:string;source:string;log:string|null}[];
  const activePane=async()=>(await tmux('display-message','-p','-t','philby:','#{pane_id}')).trim();
  const screen=()=>screenOf('philby:scribe');
  try {
    await cli('open','scribe',frameEnv);
    await until(async()=>(await screen()).includes('/keys'));
    const scribePane=await activePane();

    await tmux('send-keys','-t','philby:scribe','/keys','Enter');
    await until(async()=>(await paneList()).length===1);
    const keysPane=(await paneList())[0];
    assert.equal(keysPane.name,'keys');
    assert.equal(keysPane.target,'keys-view');
    assert.equal(keysPane.log,null);
    await until(async()=>await activePane()===keysPane.pane);
    await until(async()=>{
      const text=await screenOf(keysPane.pane);
      return text.includes('PHILBY') && text.includes('Move Across Frames & Panes');
    });

    await tmux('send-keys','-t',keysPane.pane,'Right');
    await until(async()=>(await screenOf(keysPane.pane)).includes('Step Back & Forth'));

    await tmux('send-keys','-t',keysPane.pane,'q');
    await until(async()=>(await paneList()).length===0);
    await until(async()=>await activePane()===scribePane);

    await tmux('send-keys','-t','philby:scribe','/close','Enter');
  } finally {await disposeScribe(sandbox,frameEnv);}
});
