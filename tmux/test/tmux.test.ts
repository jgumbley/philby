import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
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
function input(id:string,content:string,requestId:string) {
  const module=new URL('../../src/ipc.js',import.meta.url).href;
  return run('node',['--input-type=module','-e',`const {request}=await import(${JSON.stringify(module)}); console.log(JSON.stringify(await request(${JSON.stringify(id)},${JSON.stringify({op:'input',content,id:requestId})})));`]);
}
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
    for(const [name,value] of [['one',first],['two',second],['three',undefined]] as const) {
      const [probe]=JSON.parse(await make('-C','shared','pane-list',`id=${name}`));
      assert.equal(probe.name,'probe');
      await until(async()=>existsSync(join(tools(name),'environment.json')));
      assert.deepEqual(JSON.parse(readFileSync(join(tools(name),'environment.json'),'utf8')),{...(value===undefined?{}:{value}),config:name,selector:null,frame:name,pane:probe.pane,root,frames:env.PHILBY_FRAMES_DIR});
      assert.deepEqual(readFileSync(probe.log,'utf8').match(/FIRST-\w+/g),[`FIRST-${name}`]);
      assert.deepEqual(JSON.parse(await cli('capture',name)),[]);
    }
    await tmux('send-keys','-t','philby:one','before reset','Enter');
    await until(async()=>(await cli('capture','one')).includes('Received: before reset'));
    await cli('memory','one',{FIELD:'notes',PROMPT:'retain memory'});
    await make('-C','shared','pane-stop','id=one','PANE=probe');
    await open('one',first);
    const panes=(id:string)=>make('-C','shared','pane-list',`id=${id}`).then(value=>JSON.parse(value));
    assert.deepEqual(await panes('one'),[]);
    await tmux('send-keys','-t','philby:one','/new','Enter');
    await until(async()=>(await tmux('capture-pane','-p','-t','philby:one')).includes('Fresh session started'));
    assert.deepEqual(await panes('one'),[]);
    const archived=await cli('capture','one',{ALL:'1'});
    assert.match(archived,/Received: before reset/);
    const other=await panes('two');
    const makefile=join(tools('one'),'Makefile');
    writeFileSync(makefile,readFileSync(makefile,'utf8').replace('FIRST-','REOPEN-'));
    const edited=readFileSync(makefile,'utf8');
    await cli('close','one');
    await open('one',first);
    const [reopened]=await panes('one');
    await until(async()=>readFileSync(reopened.log,'utf8').includes('REOPEN-one'));
    assert.deepEqual(readFileSync(reopened.log,'utf8').match(/(?:FIRST|REOPEN)-\w+/g),['FIRST-one','REOPEN-one']);
    assert.equal(readFileSync(makefile,'utf8'),edited);
    assert.equal(await cli('capture','one',{ALL:'1'}),archived);
    assert.equal(JSON.parse(await cli('memory','one')).notes,'retain memory');
    assert.deepEqual(await panes('two'),other);
    await tmux('send-keys','-t','philby:two','still here','Enter');
    await until(async()=>(await cli('capture','two')).includes('Received: still here'));
    await make('cleanup');
    assert.equal(existsSync(snapshots),false);
  } finally {await make('cleanup').catch(()=>{});spawnSync('tmux',['-L',socket,'kill-server']);rmSync(directory,{recursive:true,force:true});}
});
test('interactive Make shows philby in the enclosing tmux window until detach',async()=>{
  const outerSocket=`${socket}-outer`;
  const outer=(...args:string[])=>run('tmux',['-L',outerSocket,...args]);
  try {
    const pane=(await run('tmux',['-L',outerSocket,'-f','/dev/null','new-session','-dP','-F','#{pane_id}','-c',root,'/bin/sh'],undefined,{...env,TMUX:'',KITTY_WINDOW_ID:'',PHILBY_DETACHED:''})).trim();
    await outer('set-option','-w','-t',pane,'automatic-rename-format','outer-shell');
    const name=()=>outer('display-message','-p','-t',pane,'#{window_name}');
    await until(async()=>(await name()).trim()==='outer-shell');
    await outer('send-keys','-t',pane,'make','Enter');
    await until(async()=>(await name()).trim()==='philby');
    assert.equal((await tmux('display-message','-p','-t','philby:','#{window_name}')).trim(),'+');
    await tmux('detach-client','-s','philby');
    await until(async()=>(await name()).trim()==='outer-shell');
  } finally {
    await make('cleanup').catch(()=>{});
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
    assert.doesNotMatch(await cli('list'),/^\S+\t(?:running|saved)$/m);
    await Promise.all([make(),make()]);
    assert.equal((await tmux('list-windows','-t','philby','-F','#{window_name}')).trim(),'+');
    assert.equal((await tmux('display-message','-p','-t','philby:','#{pane_id}')).trim(),creating);
    await tmux('send-keys','-t',creating,'Escape');
    await until(async()=> !/^tmux\t/m.test(await cli('list')));
    assert.deepEqual(frameNames(),[]);
    await make();
    const naming=await selector('Choose a frame ID');
    await tmux('send-keys','-t',naming,'alpha','Enter');
    await until(async()=> (await cli('list')).includes('alpha\trunning'));
    assert.deepEqual(frameNames(),['alpha']);
    assert.equal(existsSync(join(env.PHILBY_FRAMES_DIR,'alpha','.state','durable.sqlite')),true);
    assert.equal((await tmux('list-windows','-t','philby','-F','#{window_name}')).trim(),'alpha');
  } finally {await make('cleanup').catch(()=>{});spawnSync('tmux',['-L',socket,'kill-server']);rmSync(directory,{recursive:true,force:true});}
});
test('frame selection, tmux inventory, terminal input, multiline input, independent close, crash and confirmed quit',async()=>{
  let terminal:ReturnType<typeof spawn>|undefined;
  try {
    await make('id=alpha');
    assert.match(await cli('list'),/alpha\s+running/);
    await Promise.all([make('id=alpha'),make('id=alpha')]);
    assert.equal((await tmux('list-windows','-t','philby','-F','#{window_name}')).trim(),'alpha');
    assert.equal((await tmux('display-message','-p','-t','philby:alpha','#{pane_title}')).trim(),'alpha');
    const workerTools=join(env.PHILBY_FRAMES_DIR,'worker');
    mkdirSync(workerTools,{recursive:true});
    copyFileSync(join(root,'shared','frame','.env.schema'),join(workerTools,'.env.schema'));
    writeFileSync(join(workerTools,'SCOPE.md'),'');
    writeFileSync(join(workerTools,'Makefile'),'verify:\n\t@echo verified\n');
    terminal=spawn(...terminalCommand(['tmux','-L',socket,'attach-session','-t','philby']),{env:{...env,TMUX:'',TERM:'xterm-256color'},stdio:['pipe','ignore','inherit']});
    await until(async()=> (await tmux('list-clients','-F','#{client_name}')).trim()!=='');
    terminal.stdin!.write('\x1b[1;5F');
    const naming=await selector();
    const choices=await tmux('capture-pane','-p','-t',naming);
    assert.match(choices,/New frame/);assert.match(choices,/alpha/);assert.match(choices,/Open — switch to frame/);
    await tmux('send-keys','-t',naming,'Enter');
    await until(async()=> (await tmux('capture-pane','-p','-t',naming)).includes('Choose a frame ID'));
    await tmux('send-keys','-t',naming,'Bad ID','Enter');
    await until(async()=> (await tmux('capture-pane','-p','-t',naming)).includes('Frame ID must be'));
    await tmux('send-keys','-t',naming,'C-u','worker','Enter');
    await until(async()=> (await tmux('list-windows','-t','philby','-F','#{window_name}')).trim()==='alpha\nworker');
    assert.match(await cli('list'),/worker\trunning/);
    const worker=(await tmux('display-message','-p','-t','philby:worker','#{pane_id}')).trim();
    const watcher=(await tmux('split-window','-P','-F','#{pane_id}','-t',worker,'sleep','60')).trim();
    await tmux('select-pane','-t',watcher,'-T','watcher');
    await make('id=worker');
    assert.equal((await tmux('display-message','-p','-t','philby:worker','#{pane_id}')).trim(),worker);
    assert.deepEqual(JSON.parse(await cli('capture','worker')),[]);
    await tmux('kill-pane','-t',watcher);
    await tmux('select-window','-t','philby:alpha');
    terminal.stdin!.write('\x1b[1;5F');
    await until(async()=> (await tmux('display-message','-p','-t','philby:','#{window_name}')).trim()==='worker');
    assert.equal((await tmux('list-windows','-t','philby','-F','#{window_name}')).trim(),'alpha\nworker');
    await make();
    const existing=await selectorByName();
    assert.match(await tmux('capture-pane','-p','-t',existing),/alpha[\s\S]*worker/);
    await tmux('send-keys','-t',existing,'Down','Down','Enter');
    await until(async()=> (await tmux('list-windows','-t','philby','-F','#{window_name}')).trim()==='alpha\nworker');
    assert.equal((await tmux('display-message','-p','-t','philby:','#{pane_id}')).trim(),worker);
    for(const key of ['Escape','C-c','C-d']) {
      await make();
      await tmux('send-keys','-t',await selector(),key);
      await until(async()=> (await tmux('list-windows','-t','philby','-F','#{window_name}')).trim()==='alpha\nworker');
    }
    for(const key of ['Escape','C-c','C-d']) {
      await make();
      const creating=await selector();
      await tmux('send-keys','-t',creating,'Enter');
      await until(async()=> (await tmux('capture-pane','-p','-t',creating)).includes('Choose a frame ID'));
      await tmux('send-keys','-t',creating,key);
      if(key==='Escape') await tmux('send-keys','-t',await selector(),'Escape');
      await until(async()=> (await tmux('list-windows','-t','philby','-F','#{window_name}')).trim()==='alpha\nworker');
    }
    const shell=(await tmux('new-window','-d','-P','-F','#{pane_id}','-t','philby:','-n','fish','sleep','60')).trim();
    const split=(await tmux('split-window','-d','-P','-F','#{pane_id}','-t',shell,'sleep','60')).trim();
    const inventory=await cli('list');
    for(const id of [shell,split]) assert.match(inventory,new RegExp(`^tmux\\tphilby:\\d+\\.\\d+\\t${id}\\tfish\\tsleep$`,'m'));
    assert.doesNotMatch(inventory,/^fish\t(?:running|saved)$/m);
    await tmux('kill-window','-t',shell);
    await tmux('send-keys','-t','philby:alpha','hello terminal','Enter');
    await until(async()=> (await cli('capture','alpha')).includes('Received: hello terminal'));
    const prompt="line one\nline two 'quoted' $HOME `literal`\n";
    await input('alpha',prompt,'multiline');
    await until(async()=> (await cli('capture','alpha')).includes('line two'));
    await input('alpha',prompt,'multiline');
    const entries=JSON.parse(await cli('capture','alpha'));
    assert.equal(entries.filter((e:any)=>e.kind==='pi.user' && JSON.stringify(e).includes('line two')).length,1);
    await Promise.all([make('id=worker'),make('id=worker')]);
    await cli('memory','alpha',{FIELD:'notes',PROMPT:'Remember after closing'});
    const savedMemory=JSON.parse(await cli('memory','alpha'));
    await cli('close','alpha');
    await until(async()=> (await cli('list')).includes('alpha\tsaved'));
    assert.match(await cli('list'),/worker\s+running/);
    await make();
    const reopening=await selectorByName();
    assert.match(await tmux('capture-pane','-p','-t',reopening),/alpha[\s\S]*Closed — resume conversation[\s\S]*worker[\s\S]*Open — switch to frame/);
    await tmux('send-keys','-t',reopening,'Down','Enter');
    await until(async()=> (await cli('list')).includes('alpha\trunning'));
    assert.match(await cli('capture','alpha'),/Received: hello terminal/);
    assert.deepEqual(JSON.parse(await cli('memory','alpha')),savedMemory);
    await input('worker','one delivery','crash-dedupe');
    await until(async()=> (await cli('capture','worker')).includes('one delivery'));
    const status=JSON.parse(await run('node',['dist/src/cli.js','status','worker']));
    process.kill(status.pid,'SIGKILL');
    await new Promise(r=>setTimeout(r,300));
    await make('id=worker');
    await input('worker','one delivery','crash-dedupe');
    const recovered=JSON.parse(await cli('capture','worker'));
    assert.equal(recovered.filter((e:any)=>e.kind==='pi.user' && JSON.stringify(e).includes('one delivery')).length,1);
    await until(async()=> (await cli('capture','worker')).includes('Received: one delivery'));
    await until(async()=> JSON.parse(await run('node',['dist/src/cli.js','status','worker'])).work.tasks.length===0);
    await cli('memory','worker',{FIELD:'notes',PROMPT:'Remember after quitting'});
    await tmux('send-keys','-t','philby:worker','/memory notes','Enter');
    await until(async()=> (await tmux('capture-pane','-p','-t','philby:worker')).includes('Editing notes'));
    await tmux('send-keys','-t','philby:worker','Enter');
    await until(async()=> (await tmux('capture-pane','-p','-t','philby:worker')).includes('Memory saved.'));
    const conversation=JSON.parse(await cli('capture','worker'));
    const memory=JSON.parse(await cli('memory','worker'));
    const tools=readFileSync(join(directory,'frames','worker','Makefile'),'utf8');
    for(const key of ['n','Escape','C-c','C-d']) {
      await tmux('send-keys','-t','philby:worker','/quit','Enter');
      await until(async()=> (await tmux('capture-pane','-p','-t','philby:worker')).includes('Quit all Philby frames? [y/n]'));
      if(key==='n') await tmux('send-keys','-t','philby:worker','not an answer','Enter');
      await tmux('send-keys','-t','philby:worker',key,...(key==='n'?['Enter']:[]));
      await until(async()=> (await tmux('capture-pane','-p','-t','philby:worker')).includes('Quit cancelled.'));
      const active=await cli('list');
      assert.match(active,/alpha\s+running/);assert.match(active,/worker\s+running/);
      assert.deepEqual(JSON.parse(await cli('capture','worker')),conversation);
    }
    await tmux('new-window','-d','-t','philby:','-n','shell','sleep','60');
    await tmux('send-keys','-t','philby:worker','/quit','Enter');
    await until(async()=> (await tmux('capture-pane','-p','-t','philby:worker')).includes('Quit all Philby frames? [y/n]'));
    await tmux('send-keys','-t','philby:worker',' Y ','Enter');
    await until(async()=> !/^tmux\t/m.test(await cli('list')));
    assert.match(await cli('list'),/alpha\s+saved/);
    assert.match(await cli('list'),/worker\s+saved/);
    await make('id=worker');
    await make('id=alpha');
    assert.deepEqual(JSON.parse(await cli('capture','worker')),conversation);
    assert.deepEqual(JSON.parse(await cli('memory','worker')),memory);
    assert.equal(readFileSync(join(directory,'frames','worker','Makefile'),'utf8'),tools);
    assert.match(await run('make',['--no-print-directory','quit'],'n\n'),/Quit all Philby frames\? \[y\/n\]/);
    assert.match(await cli('list'),/alpha\s+running/);
    assert.match(await cli('list'),/worker\s+running/);
    await run('make',['--no-print-directory','quit'],'y\n');
    assert.match(await cli('list'),/alpha\s+saved/);
    assert.match(await cli('list'),/worker\s+saved/);
    assert.doesNotMatch(await cli('list'),/^tmux\t/m);
  } finally {await make('cleanup').catch(()=>{});spawnSync('tmux',['-L',socket,'kill-server']);terminal?.stdin?.end();terminal?.kill();rmSync(directory,{recursive:true,force:true});}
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
    const inventory=JSON.parse(await cli('pane-list','author')) as {name:string;file:string}[];
    assert.deepEqual(inventory.map(item=>item.name),[file,file]);
    assert.deepEqual(inventory.map(item=>item.file).sort(),[source,join(env.PHILBY_FRAMES_DIR,'author','final',file)].map(path=>realpathSync(path)).sort());
    await assert.rejects(cli('pane-stop','author',{PANE:file}),/Multiple panes/);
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
    await make('cleanup').catch(()=>{});
    spawnSync('tmux',['-L',socket,'kill-server']);
    rmSync(directory,{recursive:true,force:true});
  }
});
test('frame panes keep operator focus, isolate duplicate names, and retain terminal output across reruns and close',async()=>{
  const activePane=async()=>(await tmux('display-message','-p','-t','philby:','#{pane_id}')).trim();
  const windowNames=async()=>(await tmux('list-windows','-t','philby','-F','#{window_name}')).trim().split('\n');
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
    for(const [name,command] of [['lg','lg'],['btop','btop'],['wiki','wiki-pane']]) {
      const view=JSON.parse(await make('-C','shared',command,'id=research','PANE_LOG=1'));
      assert.equal(view.log,null);
      assert.equal(JSON.parse(await paneCommand('list','research'))[0].log,null);
      assert.equal((await tmux('display-message','-p','-t',view.pane,'#{pane_pipe}')).trim(),'0');
      assert.equal(existsSync(join(env.PHILBY_FRAMES_DIR,'research','panes',name,'out.log')),false);
      await paneCommand('stop','research',`PANE=${name}`);
    }
    await assert.rejects(paneCommand('start','research','PANE=wiki','TARGET=quick','PANE_LOG=no'),/PANE_LOG/);
    const quiet=JSON.parse(await paneCommand('start','research','PANE=custom','TARGET=quick','PANE_LOG=0'));
    await until(async()=>(await tmux('capture-pane','-p','-t',quiet.pane)).includes('IMMEDIATE'));
    assert.equal(quiet.log,null);
    assert.equal((await start('research','custom','quick')).log,null);
    await assert.rejects(paneCommand('start','research','PANE=custom','TARGET=quick','PANE_LOG=1'),/different logging setting/);
    await paneCommand('stop','research','PANE=custom');
    const logged=JSON.parse(await paneCommand('start','research','PANE=wiki','TARGET=quick','PANE_LOG=1'));
    await until(async()=>log(logged.log).includes('IMMEDIATE'));
    await paneCommand('stop','research','PANE=wiki');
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
    assert.deepEqual(await windowNames(),['research','monitor','details','review','monitor']);
    assert.equal((await tmux('display-message','-p','-t',review,'#{@philby_frame} #{@philby_agent}')).trim(),`review ${review}`);
    assert.equal((await tmux('display-message','-p','-t',monitor.pane,'#{@philby_frame} #{@philby_pane}')).trim(),'research monitor');
    for(const format of ['window-status-format','window-status-current-format']) {
      const label=(pane:string)=>tmux('display-message','-p','-t',pane,`#{E:${format}}`);
      assert.match(await label(review),/fg=#4FC1FF.*📡.*review/i);
      assert.match(await label(monitor.pane),/fg=#C3A6FF.*🖥.*monitor/i);
    }
    await until(async()=>log(other.log).includes('FIRST-review'));
    await tmux('select-pane','-t',monitor.pane,'-T','a program changed its title');
    assert.equal((await tmux('display-message','-p','-t',monitor.pane,'#{window_name}')).trim(),'monitor');
    assert.deepEqual(JSON.parse(await paneCommand('list','research')).map((item:{name:string})=>item.name).sort(),['details','monitor']);
    assert.match(await cli('list'),/monitor/);
    await make('id=research');
    terminal=spawn(...terminalCommand(['tmux','-L',socket,'attach-session','-t','philby']),{env:{...env,TMUX:'',TERM:'xterm-256color'},stdio:['pipe','ignore','inherit']});
    await until(async()=> (await tmux('list-clients','-F','#{client_name}')).trim()!=='');
    const research=await activePane();
    terminal.stdin!.write('\x1b[1;5F');
    await until(async()=>await activePane()===monitor.pane);
    terminal.stdin!.write('\x1b[1;5H');
    await until(async()=>await activePane()===research);
    terminal.stdin!.write('\x1b[1;5F');
    await until(async()=>await activePane()===monitor.pane);
    await tmux('send-keys','-t',monitor.pane,'first-run','Enter');
    await until(async()=>log(monitor.log).includes('ANSWER-first-run'));
    await until(async()=>/enter.*(?:restart|rerun|run again)/i.test(await tmux('capture-pane','-p','-t',monitor.pane)));
    await tmux('send-keys','-t',monitor.pane,'Enter');
    await until(async()=>log(monitor.log).split('FIRST-research').length===3);
    await tmux('send-keys','-t',monitor.pane,'second-run','Enter');
    await until(async()=>log(monitor.log).includes('ANSWER-second-run'));
    assert.doesNotMatch(await cli('capture','research',{ALL:'1'}),/FIRST-research|ANSWER-first-run|ANSWER-second-run/);
    await tmux('set-option','-p','-t',quick.pane,'@philby_pane','details',';',
      'set-option','-p','-t',quick.pane,'@philby_view',quick.pane,';',
      'join-pane','-dv','-s',quick.pane,'-t',research);
    assert.deepEqual(JSON.parse(await paneCommand('stop','research','PANE=details')),{stopped:true});
    assert.equal((await tmux('show-options','-wqv','-t',research,'@philby_agent')).trim(),research);
    assert.deepEqual(await windowNames(),['research','monitor','review','monitor']);
    assert.match(log(quick.log),/IMMEDIATE/);
    const reader=Number(readFileSync(join(env.PHILBY_FRAMES_DIR,'research','reader.pid'),'utf8'));
    const panesBeforeReset=JSON.parse(await paneCommand('list','research'));
    await cli('new-session','research');
    assert.deepEqual(JSON.parse(await paneCommand('list','research')),panesBeforeReset);
    process.kill(reader,0);
    await cli('close','research');
    await until(async()=>(await windowNames()).join(',')==='review,monitor');
    assert.throws(()=>process.kill(reader,0),{code:'ESRCH'});
    const retained=log(monitor.log);
    assert.match(retained,/ANSWER-first-run[\s\S]*ANSWER-second-run/);
    await make('id=research');
    assert.equal(log(monitor.log),retained);
    assert.deepEqual(await windowNames(),['review','monitor','research']);
    assert.deepEqual(JSON.parse(await paneCommand('list','research')),[]);
    assert.match(await paneCommand('list','review'),/monitor/);
    const otherReader=Number(readFileSync(join(env.PHILBY_FRAMES_DIR,'review','reader.pid'),'utf8'));
    process.kill(otherReader,0);
    await tmux('kill-window','-t',review);
    await until(async()=>(await windowNames()).join(',')==='research');
    assert.throws(()=>process.kill(otherReader,0),{code:'ESRCH'});
    assert.match(log(other.log),/FIRST-review/);
  } finally {
    await make('cleanup').catch(()=>{});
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
    const browser=async(name:string,command:string[])=>JSON.parse(await run(process.execPath,['--input-type=module','-e',`import {openBrowser} from './dist/tmux/index.js';console.log(JSON.stringify(openBrowser(${JSON.stringify(name)},${JSON.stringify(command)},process.cwd())))`])).pane as string;
    const chrome=await browser('chrome',['sleep','120']);
    const firefox=await browser('firefox',['sh','-c','exit 1']);
    await until(async()=>(await tmux('display-message','-p','-t',firefox,'#{pane_dead}')).trim()==='1');
    await prompt(firefox,'Kill pane firefox?');
    await key('\r');
    assert.ok((await viewIds()).includes(firefox));
    await confirm(firefox,'Kill pane firefox?');
    await until(async()=>!(await viewIds()).includes(firefox));
    assert.ok((await viewIds()).includes(chrome));
    await confirm(chrome,'Kill pane chrome?');
    await until(async()=>!(await viewIds()).includes(chrome));
    const orphan=await start('neighbor','orphan');
    const shell=(await tmux('new-window','-dP','-F','#{pane_id}','-t','philby:','-n','shell','sleep','120')).trim();
    const status=JSON.parse(await run('node',['dist/src/cli.js','status','neighbor']));
    process.kill(status.pid,'SIGKILL');
    await until(async()=>(await tmux('display-message','-p','-t',neighbor,'#{pane_dead}')).trim()==='1');
    await confirm(neighbor,'Kill frame neighbor and its panes?');
    await until(async()=>(await viewIds()).join(',')===shell);
    assert.ok(existsSync(orphan.log));
    assert.match(await cli('list'),/neighbor\tsaved/);
  } finally {
    await make('cleanup').catch(()=>{});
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
  for(const name of ['.env.schema','FRAME.md','shared','tmux']) symlinkSync(join(root,name),join(project,name));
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
    await until(async()=> (await cli('capture','alpha')).includes('Received: before model selection'));
    const before=JSON.parse(await cli('capture','alpha'));
    for(const key of ['Escape','C-c','C-d']) {
      await picker();
      assert.match(await screen(),/→ ✓ test\s/);
      assert.doesNotMatch(await screen(),/test-alternate/);
      await tmux('send-keys','-t','philby:alpha','Down',key);
      await until(async()=> (await screen()).includes('Model selection cancelled.'));
      assert.match(await screen(),/^alpha\s+test\s+ready/m);
      assert.deepEqual(JSON.parse(await cli('capture','alpha')),before);
    }
    await picker();
    await tmux('send-keys','-t','philby:alpha','test/test-alternate');
    await until(async()=> (await screen()).includes('No matching models'));
    await tmux('send-keys','-t','philby:alpha','Tab');
    await until(async()=> /→\s+test-alternate/.test(await screen()));
    await tmux('send-keys','-t','philby:alpha','Enter');
    await until(async()=> (await screen()).includes('Model set to test-alternate'));
    assert.match(await screen(),/^alpha\s+test-alternate\s+ready/m);
    assert.deepEqual(JSON.parse(await cli('capture','alpha')),before);
    await cli('close','alpha');
    await make('id=alpha');
    await until(async()=> /^alpha\s+test-alternate\s+ready/m.test(await screen()));
    await picker();
    await tmux('send-keys','-t','philby:alpha','Tab');
    await until(async()=> /→ ✓ test-alternate/.test(await screen()));
    await tmux('send-keys','-t','philby:alpha','Enter');
    await until(async()=> (await screen()).includes('Model set to test-alternate'));
    await tmux('send-keys','-t','philby:alpha','after model selection','Enter');
    await until(async()=> (await cli('capture','alpha')).includes('Received: after model selection'));
    const after=JSON.parse(await cli('capture','alpha'));
    assert.deepEqual(after.slice(0,before.length),before);
    assert.equal(after.filter((entry:any)=>entry.kind==='pi.user').length,2);
    assert.doesNotMatch(JSON.stringify(after.filter((entry:any)=>entry.kind==='pi.user')),/\/model/);
  } finally {await make('cleanup').catch(()=>{});spawnSync('tmux',['-L',socket,'kill-server']);rmSync(directory,{recursive:true,force:true});}
});

test('removed messaging commands are absent and rejected while ordinary input remains available',async()=>{
  const screen=()=>tmux('capture-pane','-p','-t','philby:quiet');
  const command=(text:string)=>tmux('send-keys','-t','philby:quiet','C-u',text,'Enter');
  try {
    await make('id=quiet');
    await until(async()=> /^quiet\s+test\s+ready/m.test(await screen()));
    assert.doesNotMatch(await screen(),/unread updates|\/updates/);
    for(const text of ['/updates','/send quiet blocked input','/report quiet blocked report']) {
      await command('/help');
      await until(async()=> (await screen()).includes('inspect or edit saved memory'));
      assert.doesNotMatch(await screen(),/\/updates|\/send|\/report/);
      await command(text);
      await until(async()=> (await screen()).includes(`Unknown command: ${text.split(' ')[0]}`));
    }
    await command('ordinary input still works');
    await until(async()=> (await cli('capture','quiet')).includes('Received: ordinary input still works'));
    assert.doesNotMatch(await cli('capture','quiet'),/blocked input|blocked report/);
    await until(async()=> /^quiet\s+test\s+ready/m.test(await screen()));
    assert.doesNotMatch(await screen(),/unread updates|\/updates/);
    assert.equal(existsSync(join(env.PHILBY_FRAMES_DIR,'quiet','.state','app.sqlite')),false);
  } finally {await make('cleanup').catch(()=>{});spawnSync('tmux',['-L',socket,'kill-server']);rmSync(directory,{recursive:true,force:true});}
});

test('plan controls preserve literal text and update the terminal from both command interfaces',async()=>{
  const screen=()=>tmux('capture-pane','-p','-t','philby:planner');
  const status=async()=>JSON.parse(await cli('plan','planner'));
  const command=(text:string)=>tmux('send-keys','-t','philby:planner','C-u',text,'Enter');
  const activeHeader=/^planner\s+test\s+ready\s+PLAN MODE\b/m;
  try {
    await make('id=planner');
    await until(async()=> /^planner\s+test\s+ready/m.test(await screen()));
    assert.deepEqual(await status(),{active:false,plan:''});
    await command('/plan on');
    await until(async()=> activeHeader.test(await screen()));
    await command('/plan invalid');
    await until(async()=> (await screen()).includes('Invalid /plan argument'));
    assert.deepEqual(await status(),{active:true,plan:''});
    await assert.rejects(cli('plan-set','planner',{ACTIVE:'invalid'}),/ACTIVE must be/);

    const approved="1. Preserve 'quotes', $HOME and `literal`.\n2. Keep $(not-a-command) as text.\n";
    const file=join(directory,'approved-plan');writeFileSync(file,approved);
    await cli('plan-set','planner',{ACTIVE:'0',PLAN:'',PROMPT_FILE:file});
    assert.deepEqual(await status(),{active:false,plan:approved});
    await until(async()=> !activeHeader.test(await screen()));
    await command('/plan on');
    await until(async()=> activeHeader.test(await screen()));
    await command('/plan off');
    await until(async()=> !activeHeader.test(await screen()));
    assert.deepEqual(await status(),{active:false,plan:approved});
    await command('/plan off   ');
    await until(async()=> (await screen()).includes('"active": false'));
    assert.deepEqual(await status(),{active:false,plan:approved});
    await cli('plan-set','planner',{ACTIVE:'0',PLAN:''});
    assert.deepEqual(await status(),{active:false,plan:approved});

    const stdinPlan='1. Plan from stdin\n2. Preserve $HOME literally\n';
    await cli('plan-set','planner',{ACTIVE:'0',PLAN:''},stdinPlan);
    assert.deepEqual(await status(),{active:false,plan:stdinPlan});
    await run(...terminalCommand([process.execPath,'dist/src/cli.js','plan-set','planner']),undefined,{...env,ACTIVE:'0',PLAN:'',PROMPT_FILE:file});
    assert.deepEqual(await status(),{active:false,plan:approved});
    await cli('plan-set','planner',{ACTIVE:'0',PLAN:approved});
    assert.deepEqual(await status(),{active:false,plan:approved});
    await cli('plan-set','planner',{ACTIVE:'1'});
    await until(async()=> activeHeader.test(await screen()));
    await cli('close','planner');
    await make('id=planner');
    await until(async()=> activeHeader.test(await screen()));
    assert.deepEqual(await status(),{active:true,plan:approved});
  } finally {await make('cleanup').catch(()=>{});spawnSync('tmux',['-L',socket,'kill-server']);rmSync(directory,{recursive:true,force:true});}
});

test('new context clears the terminal while preserving frame state and inspectable archived history',async()=>{
  const screen=()=>tmux('capture-pane','-p','-t','philby:sessions');
  const capture=async(all=false)=>JSON.parse(await cli('capture','sessions',{ALL:all?'1':'0'}));
  const idle=()=>until(async()=>JSON.parse(await run('node',['dist/src/cli.js','status','sessions'])).work.tasks.length===0);
  const command=(text:string)=>tmux('send-keys','-t','philby:sessions','C-u',text,'Enter');
  try {
    await make('id=sessions');
    await until(async()=> /^sessions\s+test\s+ready/m.test(await screen()));
    const file=join(env.PHILBY_FRAMES_DIR,'sessions','kept.txt');writeFileSync(file,'keep this work');
    await cli('memory','sessions',{FIELD:'notes',PROMPT:'Keep this memory'});
    const memory=JSON.parse(await cli('memory','sessions'));
    await command('before fresh context');
    await until(async()=>JSON.stringify(await capture()).includes('Received: before fresh context'));
    await idle();
    const before=await capture(true);
    await cli('plan-set','sessions',{ACTIVE:'0',PLAN:'Old approved plan'});
    await cli('plan-set','sessions',{ACTIVE:'1'});
    await until(async()=> /^sessions\s+test\s+ready\s+PLAN MODE\b/m.test(await screen()));
    await command('/new unexpected');
    await until(async()=> (await screen()).includes('/new takes no arguments'));
    assert.deepEqual(await capture(true),before);
    await command('/new');
    await until(async()=> (await capture()).length===1);
    assert.equal((await capture())[0].kind,'pi.reset');
    await until(async()=> !/before fresh context|PLAN MODE/.test(await screen()));
    assert.deepEqual(JSON.parse(await cli('plan','sessions')),{active:false,plan:''});
    assert.deepEqual(JSON.parse(await cli('memory','sessions')),memory);
    assert.equal(readFileSync(file,'utf8'),'keep this work');
    const archive=await capture(true);
    assert.deepEqual(archive.slice(0,before.length),before);
    assert.match(JSON.stringify(archive),/before fresh context/);

    await command('after fresh context');
    await until(async()=>JSON.stringify(await capture()).includes('Received: after fresh context'));
    await idle();
    const current=await capture(),full=await capture(true);
    assert.doesNotMatch(JSON.stringify(current),/before fresh context|Old approved plan/);
    await cli('close','sessions');
    assert.deepEqual(await capture(),current);
    assert.deepEqual(await capture(true),full);
    await make('id=sessions');
    await until(async()=> (await screen()).includes('after fresh context'));
    assert.doesNotMatch(await screen(),/before fresh context/);
    assert.deepEqual(await capture(),current);
    await cli('new-session','sessions');
    assert.deepEqual((await capture()).map((entry:any)=>entry.kind),['pi.reset']);
    assert.match(JSON.stringify(await capture(true)),/after fresh context/);
    assert.equal((await tmux('list-windows','-t','philby','-F','#{window_name}')).trim(),'sessions');
    await make();
    const chooser=await selector();
    assert.match(await tmux('capture-pane','-p','-t',chooser),/New frame[\s\S]*sessions/);
    await tmux('send-keys','-t',chooser,'Escape');
    await until(async()=> (await tmux('list-windows','-t','philby','-F','#{window_name}')).trim()==='sessions');
  } finally {await make('cleanup').catch(()=>{});spawnSync('tmux',['-L',socket,'kill-server']);rmSync(directory,{recursive:true,force:true});}
});

test('transcription pane is unique to its frame and flushes on pane and frame close',async()=>{
  const sandbox=mkdtempSync(join(tmpdir(),'philby-transcript-'));
  const fixtureRoot=join(sandbox,'root'),shared=join(fixtureRoot,'shared'),dist=join(fixtureRoot,'dist');
  const frameEnv={...env,PHILBY_ROOT:fixtureRoot,PHILBY_FRAMES_DIR:join(sandbox,'frames')};
  const command=(...args:string[])=>run('make',['--no-print-directory',...args],undefined,frameEnv);
  const agent=(action:string)=>run(process.execPath,['dist/src/cli.js',action,'scribe'],undefined,frameEnv);
  const file=join(frameEnv.PHILBY_FRAMES_DIR,'scribe','transcript.txt');
  mkdirSync(join(shared,'transcribe'),{recursive:true});mkdirSync(dist);
  for(const entry of readdirSync(join(root,'shared')).filter(name=>name!=='transcribe')) {
    if(entry==='frame') cpSync(join(root,'shared',entry),join(shared,entry),{recursive:true});
    else symlinkSync(join(root,'shared',entry),join(shared,entry));
  }
  for(const entry of ['tmux','FRAME.md','.env.schema']) symlinkSync(join(root,entry),join(fixtureRoot,entry));
  symlinkSync(join(root,'dist','src'),join(dist,'src'));
  writeFileSync(join(fixtureRoot,'Makefile'),'build:; @:\n');
  writeFileSync(join(fixtureRoot,'platform.mk'),'PHILBY_PLATFORM := Darwin\n');
  writeFileSync(join(shared,'transcribe','Makefile'),'build:; @:\n');
  writeFileSync(join(dist,'transcribe'),'#!/bin/sh\nset -eu\necho ready >> transcript.txt\nread -r stop\nsleep 0.2\necho final >> transcript.txt\n',{mode:0o700});
  const start=async()=>JSON.parse(await command('-C',shared,'transcribe','id=scribe'));
  try {
    await agent('open');
    const first=await start();
    await until(async()=>existsSync(file));
    assert.deepEqual([first.started,(await start()).started],[true,false]);
    await command('-C',shared,'pane-stop','PANE=transcribe','id=scribe');
    assert.equal(readFileSync(file,'utf8'),'ready\nfinal\n');
    assert.deepEqual(JSON.parse(await agent('pane-list')),[]);
    const second=await start();
    assert.notEqual(second.pane,first.pane);
    await until(async()=>readFileSync(file,'utf8').endsWith('ready\n'));
    await agent('close');
    assert.equal(readFileSync(file,'utf8'),'ready\nfinal\nready\nfinal\n');
  } finally {
    await agent('cleanup').catch(()=>{});
    spawnSync('tmux',['-L',socket,'kill-server']);
    rmSync(sandbox,{recursive:true,force:true});
  }
});
