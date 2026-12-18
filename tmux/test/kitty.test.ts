import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const panesBin=fileURLToPath(new URL('../../../target/release/panes',import.meta.url));
const esc='\x1b',prefix=esc+'P@kitty-cmd',suffix=esc+'\\';
const privateValue='private-kitty-environment-value';
const listing=JSON.stringify([{tabs:[{windows:[{id:17,is_self:false},{id:42,is_self:true,env:{TOKEN:privateValue}}]}]}]);

function encode(command:object,depth:number) {
  return execFileSync(panesBin,['encode-kitty',String(depth)],{input:JSON.stringify(command),encoding:'utf8'});
}

test('Kitty encoding wraps each nested tmux layer exactly once',()=>{
  const command={cmd:'ls',version:[0,43,1],no_response:false,payload:{self:true}};
  let wire=prefix+JSON.stringify(command)+suffix;
  for(let depth=0;depth<3;depth++) {
    assert.equal(encode(command,depth),wire);
    wire=esc+'Ptmux;'+wire.replaceAll(esc,esc+esc)+suffix;
  }
  assert.throws(()=>encode(command,-1));
});

async function install(responses:unknown[],interrupt=false,raw=false) {
  const setup=raw?'stty raw -echo; ':process.platform==='darwin'?'stty pendin; ':'';
  const command=`${setup}before=$(stty -g); '${panesBin}' kitty-install 0; result=$?; after=$(stty -g); if [ "$before" != "$after" ]; then printf RAW_MODE_NOT_RESTORED; fi; exit "$result"`;
  const terminal=process.platform==='darwin'
    ? spawn('/bin/bash',['-c','exec script -qF /dev/null "$@" < <(cat)','kitty-test','/bin/sh','-c',command])
    : spawn('script',['-qfec',command,'/dev/null'],{env:{...process.env,SHELL:'/bin/sh'}});
  let output='',pending='';
  const commands:{cmd:string;payload:{override?:string[]}}[]=[];
  terminal.stdout.on('data',chunk=>{
    output+=String(chunk);pending+=String(chunk);
    for(;;) {
      const start=pending.indexOf(prefix),end=pending.indexOf(suffix,start+prefix.length);
      if(start<0 || end<0) break;
      commands.push(JSON.parse(pending.slice(start+prefix.length,end)));
      pending=pending.slice(end+suffix.length);
      if(interrupt) {terminal.stdin.write('\x03');continue;}
      const response=responses[commands.length-1];
      if(response===undefined) continue;
      const wire=prefix+JSON.stringify(response)+suffix;
      for(let index=0;index<wire.length;index+=3) terminal.stdin.write(wire.slice(index,index+3));
    }
  });
  const timer=setTimeout(()=>terminal.kill('SIGKILL'),10000);
  try {
    const code=await new Promise<number|null>((resolve,reject)=>{terminal.once('error',reject);terminal.once('exit',resolve);});
    assert.equal(output.includes(privateValue),false);
    assert.equal(output.includes('RAW_MODE_NOT_RESTORED'),false,output);
    return {code,output,commands};
  } finally {clearTimeout(timer);terminal.stdin.end();terminal.kill();}
}

test('Kitty installation identifies the responding window and awaits chunked acknowledgements',async()=>{
  const result=await install([{ok:true,data:listing},{ok:true}]);
  assert.equal(result.code,0,result.output);
  assert.deepEqual(result.commands.map(command=>command.cmd),['ls','load-config']);
  assert.deepEqual(result.commands[1].payload.override,[
    'map=--when-focus-on id:42 cmd+alt+right send_key ctrl+end',
    'map=--when-focus-on id:42 cmd+alt+left send_key ctrl+home'
  ]);
});

test('Kitty installation preserves an already raw terminal',async()=>{
  const result=await install([{ok:true,data:listing},{ok:true}],false,true);
  assert.equal(result.code,0,result.output);
});

test('Kitty installation rejects failures and invalid window listings without leaking private data',async()=>{
  for(const responses of [
    [{ok:false,error:'Remote control disabled'}],
    [{ok:true,data:listing},{ok:false,error:'Mapping rejected'}],
    [{ok:true,data:privateValue}],
    [{ok:true,data:'[]'}],
    [{ok:true,data:JSON.stringify([{tabs:[{windows:[{id:1,is_self:true},{id:2,is_self:true}]}]}])}],
    [{ok:true,data:JSON.stringify([{tabs:[{windows:[{id:-1,is_self:true}]}]}])}]
  ]) {
    const result=await install(responses);
    assert.notEqual(result.code,0,result.output);
    assert.match(result.output,/Kitty .*failed|Kitty returned|Kitty did not/);
  }
});

test('Kitty installation times out and accepts Ctrl+C cancellation',async()=>{
  const timeout=await install([]);
  assert.notEqual(timeout.code,0);
  assert.match(timeout.output,/timed out/);
  const cancelled=await install([],true);
  assert.notEqual(cancelled.code,0);
  assert.match(cancelled.output,/cancelled/);
});
