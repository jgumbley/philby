import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { Provider } from '@earendil-works/pi-ai';
import { loginProvider } from '../src/login.js';

function fixture(t:TestContext) {
  const directory=mkdtempSync(join(tmpdir(),'philby-config-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const root=join(directory,'checkout with spaces');
  const agent=join(root,'.pi','agent');
  const ambient=join(directory,'ambient');
  const cwd=join(directory,'elsewhere');
  for(const path of [agent,ambient,cwd]) mkdirSync(path,{recursive:true});
  copyFileSync(new URL('../../.env.schema',import.meta.url),join(root,'.env.schema'));
  writeFileSync(join(root,'.env'),'PHILBY_CONFIG_TEST_KEY=checkout-environment-key\n');
  const env={PATH:process.env.PATH,PHILBY_ROOT:root,PI_CODING_AGENT_DIR:ambient,PI_OFFLINE:'1'};
  return {directory,root,agent,ambient,cwd,env};
}

test('standalone model runtime uses checkout configuration and credentials from any working directory',t=>{
  const f=fixture(t);
  const model={id:'checkout-model',name:'Checkout model',contextWindow:8192,maxTokens:2048};
  const provider={api:'openai-completions',baseUrl:'http://127.0.0.1:18000/v1',models:[model]};
  writeFileSync(join(f.agent,'models.json'),JSON.stringify({providers:{
    'test-project':provider,
    'test-environment':{...provider,apiKey:'$PHILBY_CONFIG_TEST_KEY'},
  }}));
  writeFileSync(join(f.agent,'auth.json'),JSON.stringify({'test-project':{type:'api_key',key:'checkout-credential'}}));
  writeFileSync(join(f.ambient,'models.json'),JSON.stringify({providers:{'test-ambient':provider}}));
  writeFileSync(join(f.ambient,'auth.json'),JSON.stringify({'test-project':{type:'api_key',key:'wrong-ambient-credential'}}));
  const module=new URL('../src/models.js',import.meta.url).href;
  const result=spawnSync(process.execPath,['--input-type=module','--eval',`
    import assert from 'node:assert/strict';
    import { availableModels, configuredModels } from ${JSON.stringify(module)};
    globalThis.fetch=async()=>{throw Error('Unexpected network request');};
    const runtime=await configuredModels();
    assert.equal(runtime.getError(),undefined);
    assert.equal(runtime.getModel('test-project','checkout-model')?.contextWindow,8192);
    assert.equal(runtime.getModel('test-ambient','checkout-model'),undefined);
    assert.equal((await runtime.getAuth('test-project'))?.auth.apiKey,'checkout-credential');
    assert.equal((await runtime.getAuth('test-environment'))?.auth.apiKey,'checkout-environment-key');
    const available=await availableModels(runtime);
    assert.deepEqual(available.filter(model=>model.provider.startsWith('test-')).map(model=>model.provider).sort(),['test-environment','test-project']);
  `],{cwd:f.cwd,env:f.env,encoding:'utf8',timeout:15000});
  assert.ifError(result.error);
  assert.equal(result.status,0,result.stderr);
});

test('CLI login stores credentials in the checkout agent directory and propagates failures',t=>{
  const f=fixture(t);
  const cli=fileURLToPath(new URL('../src/cli.js',import.meta.url));
  const saved=spawnSync(process.execPath,[cli,'login'],{
    cwd:f.cwd,
    env:{...f.env,PROVIDER:'anthropic',AUTH:'api_key'},
    input:'test-api-key-123\n',
    encoding:'utf8',
    timeout:15000,
  });
  assert.ifError(saved.error);
  assert.equal(saved.status,0,saved.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(f.agent,'auth.json'),'utf8')).anthropic,{type:'api_key',key:'test-api-key-123'});
  const missing=spawnSync(process.execPath,[cli,'login'],{
    cwd:f.cwd,
    env:{...f.env,PROVIDER:'nonexistent-provider'},
    encoding:'utf8',
    timeout:15000,
  });
  assert.ifError(missing.error);
  assert.notEqual(missing.status,0);
  assert.match(missing.stderr,/Unknown provider: nonexistent-provider/);
});

test('loginProvider supports interactive OAuth prompts, events and device IDs',async t=>{
  const f=fixture(t);
  const authPath=join(f.agent,'auth.json');
  const runtime=await ModelRuntime.create({authPath,modelsPath:null,refreshOnCreate:false});
  const captured:{deviceId?:string;selected?:string;code?:string}={};
  const provider:Provider={
    id:'test-oauth',
    name:'Test OAuth',
    auth:{
      oauth:{
        name:'Test OAuth Account',
        async login(interaction,options) {
          captured.deviceId=options?.getDeviceId?.();
          interaction.notify({type:'auth_url',url:'https://example.test/auth',instructions:'Approve access'});
          interaction.notify({type:'device_code',verificationUri:'https://example.test/device',userCode:'ABCD-1234'});
          captured.selected=await interaction.prompt({type:'select',message:'Choose workspace',options:[{id:'ws-1',label:'Primary'},{id:'ws-2',label:'Secondary'}]});
          captured.code=await interaction.prompt({type:'manual_code',message:'Paste code'});
          return {type:'oauth',access:'access-token',refresh:'refresh-token',expires:Date.now()+60_000};
        },
        async refresh(credential) {return credential;},
        async toAuth(credential) {return {apiKey:credential.access};},
      },
    },
    getModels() {return [];},
    stream() {throw Error('unused');},
    streamSimple() {throw Error('unused');},
  };
  runtime.registerNativeProvider(provider);
  const input=new PassThrough();
  const output=new PassThrough();
  let printed='';
  output.on('data',chunk=>{printed+=String(chunk);});
  input.end('2\ncode-xyz\n');
  await loginProvider({runtime,provider:'test-oauth',input,output,authPath,getDeviceId:()=>'device-42'});
  assert.deepEqual(captured,{deviceId:'device-42',selected:'ws-2',code:'code-xyz'});
  assert.match(printed,/https:\/\/example\.test\/auth/);
  assert.match(printed,/ABCD-1234/);
  assert.equal(JSON.parse(readFileSync(authPath,'utf8'))['test-oauth']?.access,'access-token');
});
