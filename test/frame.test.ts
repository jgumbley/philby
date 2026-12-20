import test from 'node:test';
import childProcess, { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall, type TranscriptContext } from '@earendil-works/pi-ai';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek';
import { AgentDoc, InboxDoc, type SubmissionDraft, type Tx } from '@earendil-works/pi-durable';
const workspace=mkdtempSync(join(tmpdir(),'philby-test-'));
const directory=join(workspace,'philby');
mkdirSync(directory,{recursive:true});
process.env.PHILBY_ROOT=directory;process.env.PHILBY_FRAMES_DIR=join(directory,'frames');
cpSync(new URL('../../.env.schema',import.meta.url),join(directory,'.env.schema'));
const agentRules=readFileSync(new URL('../../AGENTS.md',import.meta.url),'utf8').trim();
writeFileSync(join(directory,'AGENTS.md'),agentRules);
const guidance=readFileSync(new URL('../../FRAME.md',import.meta.url),'utf8').trim();
writeFileSync(join(directory,'FRAME.md'),guidance);
cpSync(new URL('../../shared/frame',import.meta.url),join(directory,'shared','frame'),{recursive:true});
const defaultScope=readFileSync(new URL('../../shared/frame/SCOPE.md',import.meta.url),'utf8');
const sharedMakefile=readFileSync(new URL('../../shared/Makefile',import.meta.url),'utf8');
writeFileSync(join(directory,'shared','Makefile'),sharedMakefile);
const {Frame,ctx}=await import('../src/frame.js');
const {frameSettingsPath,readFrameSettings,writeFrameSettings}=await import('../src/frame-config.js');
const {paths,prepare}=await import('../src/store.js');
const {request}=await import('../src/ipc.js');
const model={provider:'test',modelId:'test'};
function fixture(responses: Parameters<ReturnType<typeof fauxProvider>['setResponses']>[0]=[fauxAssistantMessage('done')], speed=10000) {
  const faux=fauxProvider({provider:'test',models:[{id:'test'}],tokensPerSecond:speed});
  faux.setResponses(responses);const models=createModels();models.setProvider(faux.provider);return {models,faux};
}
async function until(fn:()=>Promise<boolean>|boolean) {for(let i=0;i<200;i++){if(await fn())return;await new Promise(r=>setTimeout(r,25));}throw Error('Timed out');}
function runCli(command:string,environment:NodeJS.ProcessEnv,input?:string) {
  return new Promise<{code:number|null;stdout:string;stderr:string}>((resolve,reject)=>{
    const child=spawn(process.execPath,['--disable-warning=ExperimentalWarning',new URL('../src/cli.js',import.meta.url).pathname,command],{env:{...process.env,id:undefined,PHILBY_FRAME:undefined,...environment},stdio:['pipe','pipe','pipe']});
    let stdout='',stderr='';
    child.stdout.on('data',chunk=>stdout+=chunk);
    child.stderr.on('data',chunk=>stderr+=chunk);
    child.once('error',reject);
    child.once('close',code=>resolve({code,stdout,stderr}));
    child.stdin.end(input);
  });
}
test('a missing saved provider fails without replacing the conversation or retaining its lock',async()=>{
  const configured=fixture();
  const p=await Frame.open('missing-provider',configured.models,model);
  const id=p.conversation.id;
  assert.equal((await (await p.conversation.submit({type:'input',content:'Keep the saved provider selection'},ctx)).wait(ctx)).status,'done');
  const history=(await p.conversation.context(ctx)).messages;
  await p.close();
  const empty=createModels();
  await assert.rejects(Frame.open('missing-provider',empty,{provider:'replacement',modelId:'other'}),/Saved model unavailable: test\/test/);
  const reopened=await Frame.open('missing-provider',configured.models,model);
  try {
    assert.equal(reopened.conversation.id,id);
    assert.deepEqual((await reopened.conversation.agent(ctx)).model,model);
    assert.deepEqual((await reopened.conversation.context(ctx)).messages,history);
  }finally{await reopened.close();}
});
test('reopening uses the saved model and history without evaluating the new-frame default',async()=>{
  const configured=fixture();
  const p=await Frame.open('lazy-default',configured.models,model);
  const id=p.conversation.id;
  assert.equal((await (await p.conversation.submit({type:'input',content:'Keep this conversation'},ctx)).wait(ctx)).status,'done');
  const history=(await p.conversation.context(ctx)).messages;
  await p.close();
  const reopened=await Frame.open('lazy-default',configured.models,()=>{throw Error('default must not be read');});
  try {
    assert.equal(reopened.conversation.id,id);
    assert.deepEqual((await reopened.conversation.agent(ctx)).model,model);
    assert.deepEqual((await reopened.conversation.context(ctx)).messages,history);
  }finally{await reopened.close();}
});
test('an unavailable new-frame default leaves no saved root conversation',async()=>{
  const configured=fixture();
  await assert.rejects(Frame.open('invalid-default',configured.models,()=>({provider:'missing',modelId:'unavailable'})),/Model unavailable: missing\/unavailable/);
  assert.equal(existsSync(join(paths('invalid-default').state,'durable.sqlite')),false);
  assert.equal(existsSync(frameSettingsPath(paths('invalid-default').tools)),false);
  const reopened=await Frame.open('invalid-default',configured.models,()=>model);
  try {assert.deepEqual((await reopened.conversation.agent(ctx)).model,model);}
  finally{await reopened.close();}
});
test('edited frame settings control reopening without replacing saved history',async()=>{
  const alternate={provider:'test',modelId:'owner/alternate'};
  const provider=fauxProvider({provider:'test',models:[{id:model.modelId},{id:alternate.modelId,reasoning:true}],tokensPerSecond:10000});
  provider.setResponses([fauxAssistantMessage('saved answer')]);
  const models=createModels();models.setProvider(provider.provider);
  const p=await Frame.open('settings-authority',models,model);
  const id=p.conversation.id;
  assert.equal((await (await p.conversation.submit({type:'input',content:'retained history'},ctx)).wait(ctx)).status,'done');
  const history=await p.operation({op:'capture'});
  await p.close();
  const file=frameSettingsPath(paths(p.id).tools);
  const source=JSON.stringify({model:'test/owner/alternate',thinkingLevel:'high'},null,2)+'\n';
  writeFileSync(file,source);
  const reopened=await Frame.open(p.id,models,()=>{throw Error('new-frame default must not be evaluated');});
  try {
    assert.equal(reopened.conversation.id,id);
    assert.deepEqual((await reopened.conversation.agent(ctx)).model,alternate);
    assert.equal((await reopened.conversation.agent(ctx)).thinkingLevel,'high');
    assert.deepEqual(await reopened.operation({op:'capture'}),history);
    assert.equal(readFileSync(file,'utf8'),source);
    assert.equal(provider.state.callCount,1);
  } finally {await reopened.close();}
});
test('reopening a frame with a saved conversation fails if settings.json is missing',async()=>{
  const f=fixture();
  const p=await Frame.open('settings-missing',f.models,model);
  await p.close();
  const file=frameSettingsPath(paths(p.id).tools);
  rmSync(file);
  await assert.rejects(Frame.open(p.id,f.models,()=>{throw Error('must not use default');}),/Missing \.state\/settings\.json/);
  assert.equal(existsSync(file),false);
});
test('invalid saved frame configuration fails without replacing the store or retaining its lock',async()=>{
  const f=fixture();
  const p=await Frame.open('settings-invalid',f.models,model);
  const id=p.conversation.id;
  assert.equal((await (await p.conversation.submit({type:'input',content:'must survive invalid settings'},ctx)).wait(ctx)).status,'done');
  const history=await p.operation({op:'capture'});
  await p.close();
  const tools=paths(p.id).tools,file=frameSettingsPath(tools),schema=join(tools,'.env.schema');
  const original=readFileSync(file,'utf8'),originalSchema=readFileSync(schema,'utf8');
  writeFileSync(file,JSON.stringify({model:'secret-invalid-marker'}));
  await assert.rejects(Frame.open(p.id,f.models,model),error=>error instanceof Error && /invalid/i.test(error.message) && !error.message.includes('secret-invalid-marker'));
  assert.equal(readFileSync(file,'utf8'),JSON.stringify({model:'secret-invalid-marker'}));
  writeFileSync(file,original);
  rmSync(schema);
  await assert.rejects(Frame.open(p.id,f.models,model),/schema|missing/i);
  assert.equal(existsSync(schema),false);
  writeFileSync(schema,originalSchema);
  const reopened=await Frame.open(p.id,f.models,model);
  try {
    assert.equal(reopened.conversation.id,id);
    assert.deepEqual((await reopened.conversation.agent(ctx)).model,model);
    assert.deepEqual(await reopened.operation({op:'capture'}),history);
  } finally {await reopened.close();}
});
test('failed settings writes leave the runtime and saved selection unchanged',async t=>{
  const alternate={provider:'test',modelId:'alternate'};
  const models=createModels();models.setProvider(fauxProvider({provider:'test',models:[{id:model.modelId},{id:alternate.modelId}]}).provider);
  const p=await Frame.open('settings-write-failure',models,model);
  const tools=paths(p.id).tools,file=frameSettingsPath(tools),original=readFileSync(file,'utf8');
  const rename=t.mock.method(fs,'renameSync',()=>{throw Error('injected settings write failure');});
  syncBuiltinESMExports();
  try {
    await assert.rejects(p.operation({op:'model',...alternate}),/injected settings write failure/);
    assert.equal(readFileSync(file,'utf8'),original);
    assert.deepEqual((await p.conversation.agent(ctx)).model,model);
    assert.equal(p.closing,false);
  } finally {
    rename.mock.restore();syncBuiltinESMExports();
    await p.close();
  }
});
test('a synchronization failure after publishing settings closes the frame and reconciles on reopen',async t=>{
  const alternate={provider:'test',modelId:'alternate'};
  const models=createModels();models.setProvider(fauxProvider({provider:'test',models:[{id:model.modelId},{id:alternate.modelId}]}).provider);
  const p=await Frame.open('settings-sync-failure',models,model);
  const id=p.conversation.id,tools=paths(p.id).tools;
  const originalSync=fs.fsyncSync;
  const sync=t.mock.method(fs,'fsyncSync',(descriptor:number)=>{
    if(fs.fstatSync(descriptor).isDirectory()) throw Error('injected directory sync failure');
    originalSync(descriptor);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(p.operation({op:'model',...alternate}),/saved but synchronization failed/);
    assert.equal(p.closing,true);
    assert.deepEqual(readFrameSettings(tools),{model:alternate});
  } finally {
    sync.mock.restore();syncBuiltinESMExports();
    await p.close();
  }
  const reopened=await Frame.open(p.id,models,model);
  try {
    assert.equal(reopened.conversation.id,id);
    assert.deepEqual((await reopened.conversation.agent(ctx)).model,alternate);
  } finally {await reopened.close();}
});
test('saved settings reconcile after a failed runtime projection',async t=>{
  const alternate={provider:'test',modelId:'alternate'};
  const models=createModels();models.setProvider(fauxProvider({provider:'test',models:[{id:model.modelId},{id:alternate.modelId}]}).provider);
  const p=await Frame.open('settings-projection-failure',models,model);
  const id=p.conversation.id,tools=paths(p.id).tools;
  const configure=t.mock.method(p.conversation,'configure',async()=>{throw Error('injected projection failure');});
  try {
    await assert.rejects(p.operation({op:'model',...alternate}),/injected projection failure/);
    assert.equal(p.closing,true);
    assert.deepEqual(readFrameSettings(tools),{model:alternate});
  } finally {configure.mock.restore();await p.close();}
  const reopened=await Frame.open(p.id,models,model);
  try {
    assert.equal(reopened.conversation.id,id);
    assert.deepEqual((await reopened.conversation.agent(ctx)).model,alternate);
  } finally {await reopened.close();}
});
test('concurrent frame setting updates serialize without losing model changes',async()=>{
  const alternate={provider:'test',modelId:'alternate'};
  const provider=fauxProvider({provider:'test',models:[{id:model.modelId},{id:alternate.modelId}]});
  const models=createModels();models.setProvider(provider.provider);
  const p=await Frame.open('settings-concurrent',models,model);
  try {
    await Promise.all([
      p.operation({op:'model',...alternate}),
      p.operation({op:'model',...model}),
      p.operation({op:'model',...alternate}),
    ]);
    assert.deepEqual(readFrameSettings(paths(p.id).tools),{model:alternate});
    assert.deepEqual((await p.conversation.agent(ctx)).model,alternate);
    assert.equal(provider.state.callCount,0);
  } finally {await p.close();}
});
test('provider switching preserves running tools, queued input and the saved conversation',async()=>{
  const effect=join(directory,'model-effect'),release=join(directory,'model-release');
  const alternate={provider:'second',modelId:'test-alternate'};
  const faux=fauxProvider({provider:'test',models:[{id:'test'},{id:alternate.modelId}],tokensPerSecond:10000});
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('bash',{command:`echo once >> '${effect}'; while [ ! -f '${release}' ]; do sleep .02; done`})],{stopReason:'toolUse'})
  ]);
  const models=createModels();models.setProvider(faux.provider);
  const second=fauxProvider({provider:alternate.provider,models:[{id:alternate.modelId}],tokensPerSecond:10000});
  second.setResponses([fauxAssistantMessage('switched answer'),fauxAssistantMessage('queued answer'),fauxAssistantMessage('reopened answer')]);
  models.setProvider(second.provider);
  writeFrameSettings(prepare('model-switch').tools,{model,thinkingLevel:'high'});
  const p=await Frame.open('model-switch',models,model);
  const other=await Frame.open('model-other',fixture().models,model);
  try {
    const conversationId=p.conversation.id;
    assert.deepEqual((await p.conversation.agent(ctx)).model,model);
    const running=await p.conversation.submit({type:'input',content:'before switching'},ctx);
    await until(()=>existsSync(effect));
    const queued=await p.conversation.submit({type:'input',content:'queued during switch',whenBusy:'followUp'},ctx);
    const before=await p.operation({op:'capture'});
    const selected=await request('model-switch',{op:'model',...alternate});
    assert.deepEqual(selected.model,alternate);
    assert.equal(p.conversation.id,conversationId);
    assert.deepEqual(await p.operation({op:'capture'}),before);
    assert.deepEqual((await other.conversation.agent(ctx)).model,model);
    assert.equal((await p.conversation.agent(ctx)).thinkingLevel,'high');
    await assert.rejects(request('model-switch',{op:'model',provider:'test',modelId:'missing'}),/Model unavailable/);
    await assert.rejects(request('model-switch',{op:'model',provider:'missing',modelId:alternate.modelId}),/Model unavailable/);
    assert.deepEqual((await p.conversation.agent(ctx)).model,alternate);
    writeFileSync(release,'');
    assert.equal((await running.wait(ctx)).status,'done');
    assert.equal((await queued.wait(ctx)).status,'done');
    await p.conversation.waitForIdle(ctx);
    const history=(await p.conversation.context(ctx)).messages;
    assert.deepEqual(history.filter(m=>m.role==='assistant').map(m=>m.model),['test',alternate.modelId,alternate.modelId]);
    assert.deepEqual(history.filter(m=>m.role==='assistant').map(m=>m.provider),['test','second','second']);
    assert.equal(readFileSync(effect,'utf8'),'once\n');
    await p.close();
    const reopened=await Frame.open('model-switch',models,model);
    try {
      assert.equal(reopened.conversation.id,conversationId);
      assert.deepEqual((await reopened.conversation.agent(ctx)).model,alternate);
      assert.equal((await (await reopened.conversation.submit({type:'input',content:'after reopening'},ctx)).wait(ctx)).status,'done');
      const messages=(await reopened.conversation.context(ctx)).messages;
      assert.deepEqual(messages.filter(m=>m.role==='assistant').map(m=>m.model),['test',alternate.modelId,alternate.modelId,alternate.modelId]);
      assert.ok(JSON.stringify(messages).includes('before switching'));
      assert.ok(JSON.stringify(messages).includes('queued during switch'));
    }finally{await reopened.close();}
  }finally{writeFileSync(release,'');await p.close();await other.close();}
});
test('native model thinking preferences apply on selection and preserve explicit saved choices',async()=>{
  const settingsDir=join(directory,'.pi','agent'),settingsFile=join(settingsDir,'settings.json');
  mkdirSync(settingsDir,{recursive:true});
  const previous=existsSync(settingsFile)?readFileSync(settingsFile,'utf8'):undefined;
  const selected={provider:'preferences',modelId:'owner/thinking'};
  const other={provider:'preferences',modelId:'unconfigured'};
  const provider=fauxProvider({provider:selected.provider,models:[{id:selected.modelId,reasoning:true},{id:other.modelId,reasoning:true}]});
  const models=createModels();models.setProvider(provider.provider);
  writeFileSync(settingsFile,JSON.stringify({modelThinkingLevels:{[`${selected.provider}/${selected.modelId}`]:'medium'}}));
  let p:Awaited<ReturnType<typeof Frame.open>>|undefined;
  try {
    p=await Frame.open('thinking-preferences',models,selected);
    const id=p.conversation.id;
    assert.equal((await p.conversation.agent(ctx)).thinkingLevel,'medium');
    await p.close();p=undefined;
    writeFrameSettings(paths('thinking-preferences').tools,{model:selected,thinkingLevel:'high'});
    p=await Frame.open('thinking-preferences',models,other);
    assert.equal(p.conversation.id,id);
    assert.deepEqual((await p.conversation.agent(ctx)).model,selected);
    assert.equal((await p.conversation.agent(ctx)).thinkingLevel,'high');
    await p.operation({op:'model',...other});
    assert.equal((await p.conversation.agent(ctx)).thinkingLevel,'high');
    await p.operation({op:'model',...selected});
    assert.equal((await p.conversation.agent(ctx)).thinkingLevel,'medium');
    await p.close();p=undefined;
    writeFrameSettings(paths('thinking-preferences').tools,{model:selected});
    p=await Frame.open('thinking-preferences',models,other);
    assert.equal((await p.conversation.agent(ctx)).thinkingLevel,'medium');
    assert.equal(provider.state.callCount,0);
  }finally{
    await p?.close();
    if(previous===undefined)rmSync(settingsFile,{force:true});else writeFileSync(settingsFile,previous);
  }
});
test('compaction profiles follow model switches and reload when a frame reopens',async()=>{
  const settingsDir=join(directory,'.pi','agent'),settingsFile=join(settingsDir,'settings.json');
  mkdirSync(settingsDir,{recursive:true});
  const previous=existsSync(settingsFile)?readFileSync(settingsFile,'utf8'):undefined;
  const alternate={provider:'compaction-other',modelId:'owner/compact'};
  const profiles={compaction:{modelOverrides:{
    'test/test':{reserveTokens:8192,keepRecentTokens:12000},
    [`${alternate.provider}/${alternate.modelId}`]:{reserveTokens:16384,keepRecentTokens:4000},
  }}};
  writeFileSync(settingsFile,JSON.stringify(profiles));
  const first=fauxProvider({provider:'test',models:[{id:'test',contextWindow:32768,maxTokens:4000}],tokensPerSecond:10000});
  first.setResponses([fauxAssistantMessage('first answer')]);
  const second=fauxProvider({provider:alternate.provider,models:[{id:alternate.modelId,contextWindow:32768,maxTokens:4000}],tokensPerSecond:10000});
  second.setResponses([fauxAssistantMessage('summary of older history'),fauxAssistantMessage('switched answer'),fauxAssistantMessage('next answer'),fauxAssistantMessage('reopened answer')]);
  const models=createModels();models.setProvider(first.provider);models.setProvider(second.provider);
  let p:Awaited<ReturnType<typeof Frame.open>>|undefined;
  const seed=async(frame:Awaited<ReturnType<typeof Frame.open>>)=>{
    for(let n=0;n<3;n++)await frame.conversation.submit({type:'write',entry:{kind:'fixture',model:[{role:'user',content:`history ${n}: ${'x'.repeat(24000)}`,timestamp:Date.now()}]}},ctx);
  };
  const submit=async(frame:Awaited<ReturnType<typeof Frame.open>>,content:string)=>{
    assert.equal((await (await frame.conversation.submit({type:'input',content},ctx)).wait(ctx)).status,'done');
    await frame.conversation.waitForIdle(ctx);
  };
  try {
    p=await Frame.open('compaction-profile',models,model);
    const id=p.conversation.id;
    await seed(p);
    await submit(p,'continue');
    assert.equal(first.state.callCount,1);
    assert.equal((await p.conversation.context(ctx)).head,undefined);
    await p.operation({op:'model',...alternate});
    await submit(p,'use the selected model');
    const head=(await p.conversation.context(ctx)).head;
    assert.ok(head);
    assert.equal(second.state.callCount,2);
    await submit(p,'continue after compaction');
    assert.equal(second.state.callCount,3);
    assert.deepEqual((await p.conversation.context(ctx)).head,head);
    await p.close();p=undefined;
    writeFileSync(settingsFile,JSON.stringify({compaction:{...profiles.compaction,enabled:false}}));
    p=await Frame.open('compaction-profile',models,model);
    assert.equal(p.conversation.id,id);
    assert.deepEqual((await p.conversation.agent(ctx)).model,alternate);
    await seed(p);
    await submit(p,'settings changed while closed');
    assert.equal(second.state.callCount,4);
    assert.deepEqual((await p.conversation.context(ctx)).head,head);
  }finally{
    await p?.close();
    if(previous===undefined)rmSync(settingsFile,{force:true});else writeFileSync(settingsFile,previous);
  }
});
async function providerRequest(context:TranscriptContext) {
  const providerModel=deepseekProvider().getModels().find(candidate=>candidate.compat?.supportsMidConvoSystemMessages);
  assert.ok(providerModel);
  type Payload = {messages:{role:string;content:string}[];tools:{function:{name:string}}[]};
  let payload:Payload|undefined;
  const response=await streamSimple(providerModel,context,{
    apiKey:'offline-test-placeholder',
    fetch:async()=>{throw Error('Network forbidden in provider request test');},
    onPayload:value=>{payload=value as Payload;throw Error('Offline payload captured');}
  }).result();
  assert.equal(response.errorMessage,'Offline payload captured');
  assert.ok(payload);
  const system=payload.messages.filter(message=>message.role==='system').map(message=>message.content).join('\n\n');
  const tools=payload.tools.map(tool=>tool.function.name).sort();
  return {system,tools};
}
function assertPromptOrder(system:string,...sections:string[]) {
  let previous=-1;
  for(const section of sections) {
    const index=system.indexOf(section);
    const label=section.split('\n')[0];
    assert.ok(index>previous,`Missing or misplaced section: ${label}`);
    assert.equal(system.lastIndexOf(section),index,`Duplicate section: ${label}`);
    previous=index;
  }
}
const pixel='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
test('bash returns Make output and the requested image in one tool result',async()=>{
  const image='tmp/last light.PNG';
  let next:TranscriptContext|undefined;
  const f=fixture([
    fauxAssistantMessage([fauxToolCall('bash',{command:'make --no-print-directory render',image,timeout:5})],{stopReason:'toolUse'}),
    async context=>{next=context;return fauxAssistantMessage('reviewed');}
  ]);
  const p=await Frame.open('bash-image',f.models,model);
  try {
    const dir=paths(p.id).tools;
    writeFileSync(join(dir,'pixel.png'),pixel,'base64');
    writeFileSync(join(dir,'Makefile'),`render:\n\t@mkdir -p tmp\n\t@cp pixel.png "${image}"\n\t@echo rendered\n`);
    await (await p.conversation.submit({type:'input',content:'render and review'},ctx)).wait(ctx);
    assert.ok(next);
    const results=next.messages.filter(m=>m.role==='toolResult');
    assert.equal(results.length,1);
    const [result]=results;
    assert.equal(result.toolName,'bash');
    assert.equal(result.isError,false);
    assert.deepEqual(result.content,[{type:'text',text:'rendered\n'},{type:'image',data:pixel,mimeType:'image/png'}]);
    assert.deepEqual(result.details,{path:fs.realpathSync(join(dir,image))});
    const bash=(await p.conversation.agent(ctx)).tools.find(tool=>tool.name==='bash');
    assert.ok(bash);
    assert.partialDeepStrictEqual(bash.parameters,{properties:{image:{type:'string'}}});
  }finally{await p.close();}
});
test('bash keeps command output without attaching images on command or image errors',async()=>{
  const calls=[
    {command:'echo stopped; exit 7',image:'old.png'},
    {command:'echo missing',image:'missing.png'},
    {command:'echo escaped',image:'link.png'},
  ].map(args=>fauxToolCall('bash',args));
  const f=fixture([fauxAssistantMessage(calls,{stopReason:'toolUse'}),fauxAssistantMessage('done')]);
  const p=await Frame.open('bash-image-errors',f.models,model);
  try {
    const dir=paths(p.id).tools;
    writeFileSync(join(dir,'old.png'),pixel,'base64');
    writeFileSync(join(directory,'external.png'),pixel,'base64');
    fs.symlinkSync(join(directory,'external.png'),join(dir,'link.png'));
    await (await p.conversation.submit({type:'input',content:'render'},ctx)).wait(ctx);
    const results=(await p.conversation.context(ctx)).messages.filter(m=>m.role==='toolResult');
    assert.equal(results.length,calls.length);
    for(const [i,pattern] of [/stopped.*code 7/s,/missing.*ENOENT/s,/escaped.*inside the frame/s].entries()) {
      const result=results[i];
      assert.ok(result.isError);
      assert.equal(result.details,undefined);
      assert.ok(result.content.every(item=>item.type==='text'));
      assert.match(result.content.map(item=>item.text).join(''),pattern);
    }
  }finally{await p.close();}
});
test('show_image returns the image and canonical display path',async()=>{
  const path='pixel.PNG';
  const f=fixture([fauxAssistantMessage([fauxToolCall('show_image',{path})],{stopReason:'toolUse'}),fauxAssistantMessage('done')]);
  cpSync(join(directory,'shared','frame'),paths('image-valid').tools,{recursive:true});
  const p=await Frame.open('image-valid',f.models,model);
  try {
    const file=join(paths(p.id).tools,path);
    writeFileSync(file,pixel,'base64');
    await (await p.conversation.submit({type:'input',content:'display'},ctx)).wait(ctx);
    const result=(await p.conversation.context(ctx)).messages.find(m=>m.role==='toolResult');
    assert.ok(result && !result.isError);
    assert.deepEqual(result.details,{path:fs.realpathSync(file)});
    assert.deepEqual(result.content,[{type:'text',text:`Displayed ${path}`},{type:'image',data:pixel,mimeType:'image/png'}]);
  }finally{await p.close();}
});
test('show_image sends only the question and image to the selected vision model and returns text',async()=>{
  const path='pixel.png', prompt='What colour?', target='vision/viewer';
  const f=fixture([fauxAssistantMessage([fauxToolCall('show_image',{path,target,prompt})],{stopReason:'toolUse'}),fauxAssistantMessage('done')]);
  const vision=fauxProvider({provider:'vision',models:[{id:'viewer',input:['text','image']}]});
  let messages:TranscriptContext['messages']=[];
  vision.setResponses([context=>{messages=context.messages;return fauxAssistantMessage('Red.');}]);
  f.models.setProvider(vision.provider);
  const p=await Frame.open('image-target',f.models,model);
  try {
    const file=join(paths(p.id).tools,path);
    writeFileSync(file,pixel,'base64');
    await (await p.conversation.submit({type:'input',content:'private context'},ctx)).wait(ctx);
    const result=(await p.conversation.context(ctx)).messages.find(m=>m.role==='toolResult');
    assert.ok(result && !result.isError);
    assert.deepEqual(result.details,{path:fs.realpathSync(file)});
    assert.deepEqual(result.content,[{type:'text',text:'Red.'}]);
    assert.equal(messages.length,1);
    assert.deepEqual(messages[0].content,[{type:'text',text:prompt},{type:'image',data:pixel,mimeType:'image/png'}]);
    assert.deepEqual((await p.conversation.agent(ctx)).model,model);
  }finally{await p.close();}
});
test('show_image rejects unavailable and text-only targets without sending images',async()=>{
  const {describeImage}=await import('../src/frame.js');
  const {models}=fixture();
  const text=fauxProvider({provider:'text',models:[{id:'only',input:['text']}]});
  models.setProvider(text.provider);
  await assert.rejects(describeImage(models,directory,'pixel.png','unknown/model'),/Unknown image model/);
  await assert.rejects(describeImage(models,directory,'pixel.png','text/only'),/does not accept images/);
});
test('show_image rejects escapes, unsupported extensions, directories and oversized files',async()=>{
  const outside=join(directory,'frames','outside.png');
  const invalid=[outside,'../outside.png','link.png','pixel.txt','dir.png','large.png'];
  const calls=invalid.map(path=>fauxToolCall('show_image',{path}));
  const f=fixture([fauxAssistantMessage(calls,{stopReason:'toolUse'}),fauxAssistantMessage('done')]);
  cpSync(join(directory,'shared','frame'),paths('image-invalid').tools,{recursive:true});
  const p=await Frame.open('image-invalid',f.models,model);
  try {
    const {tools}=paths(p.id);
    writeFileSync(outside,pixel,'base64');
    fs.symlinkSync(outside,join(tools,'link.png'));
    writeFileSync(join(tools,'pixel.txt'),pixel,'base64');
    mkdirSync(join(tools,'dir.png'));
    writeFileSync(join(tools,'large.png'),'');
    fs.truncateSync(join(tools,'large.png'),10*1024*1024+1);
    await (await p.conversation.submit({type:'input',content:'display'},ctx)).wait(ctx);
    const results=(await p.conversation.context(ctx)).messages.filter(m=>m.role==='toolResult');
    assert.equal(results.length,invalid.length);
    for(const result of results) assert.ok(result.isError);
  }finally{await p.close();}
});
test('opening yields between images and a new image at the same path leaves earlier turns in scrollback',async t=>{
  const {startTui}=await import('../src/tui.js');
  const {ProcessTerminal}=await import('@earendil-works/pi-tui');
  const path='preview.png';
  const f=fixture([
    fauxAssistantMessage([fauxToolCall('show_image',{path}),fauxToolCall('show_image',{path})],{stopReason:'toolUse'}),
    fauxAssistantMessage('line\n\n'.repeat(20)+'first done'),
    fauxAssistantMessage([fauxToolCall('bash',{command:'make preview',image:path})],{stopReason:'toolUse'}),
    fauxAssistantMessage('second done')
  ]);
  const frame=await Frame.open('image-scrollback',f.models,model);
  const {tools}=paths(frame.id);
  const turn=async(content:string)=>(await frame.conversation.submit({type:'input',content},ctx)).wait(ctx);
  let output='';
  const starts:number[]=[];
  let tick=0;
  const terminal=ProcessTerminal.prototype;
  for(const name of ['start','stop','hideCursor','showCursor'] as const) t.mock.method(terminal,name,()=>{});
  t.mock.getter(terminal,'rows',()=>12);
  t.mock.method(terminal,'write',(text:string)=>{output+=text;});
  const exec=t.mock.method(childProcess,'execFileSync',(command:string,args:string[],options:{input?:Buffer})=>{
    if(command!=='kitten') return '1';
    starts.push(tick);
    setImmediate(()=>tick++);
    const bytes=options.input ?? readFileSync(args.at(-1)!);
    return bytes.equals(Buffer.from(pixel,'base64'))?'original image':'second image';
  });
  syncBuiltinESMExports();
  t.after(()=>{exec.mock.restore();syncBuiltinESMExports();});
  try {
    writeFileSync(join(tools,path),pixel,'base64');
    writeFileSync(join(tools,'Makefile'),`preview:\n\t@printf replacement > ${path}\n`);
    await turn('display first');
    await startTui(frame,async()=>{});
    await until(()=>output.includes('first done'));
    assert.deepEqual(starts,[0,1]);
    assert.match(output,/original image/);
    output='';
    await turn('display next');
    await until(()=>output.includes('second done'));
    assert.ok(!output.includes('\x1b[3J'),'tmux scrollback was cleared');
    assert.deepEqual(output.match(/(?:original|second) image/g),['second image']);
  }finally{await frame.close();}
});
test('show_image reuses 256 images across redraws and evicts the oldest on overflow',async t=>{
  const {kittyImage}=await import('../src/tui.js');
  const dir=mkdtempSync(join(directory,'render-'));
  const files=Array.from({length:257},(_,i)=>{
    const file=join(dir,`${i}.png`);
    writeFileSync(file,pixel,'base64');
    return file;
  });
  let renders=0;
  const exec=t.mock.method(childProcess,'execFileSync',(command:string)=>command==='kitten'?String(++renders):'1');
  syncBuiltinESMExports();
  try {
    const render=(file:string)=>kittyImage(dir,file).render(80)[0];
    for(let pass=0;pass<2;pass++) {
      for(let i=0;i<256;i++) assert.equal(render(files[i]),String(i+1));
    }
    assert.equal(render(files[256]),'257');
    assert.equal(render(files[0]),'258');
  }finally{exec.mock.restore();syncBuiltinESMExports();}
});
test('show_image refreshes on resize or replacement and falls back for missing files, Kitty or tmux failures',async()=>{
  const {kittyImage}=await import('../src/tui.js');
  const dir=mkdtempSync(join(directory,'render-'));
  const file=join(dir,'pixel.png');
  const image=kittyImage(dir,file);
  const {PATH,TMUX}=process.env;
  try {
    process.env.PATH=dir;
    delete process.env.TMUX;
    writeFileSync(file,pixel,'base64');
    assert.match(image.render(80).join(''),/Image unavailable/);
    const kitty=join(dir,'kitten');
    writeFileSync(kitty,'#!/bin/sh\necho first',{mode:0o755});
    assert.equal(image.render(80)[0],'first');
    writeFileSync(kitty,'#!/bin/sh\necho resized');
    assert.equal(image.render(80)[0],'first');
    assert.equal(image.render(40)[0],'resized');
    writeFileSync(kitty,'#!/bin/sh\necho replaced');
    fs.appendFileSync(file,'x');
    assert.equal(image.render(40)[0],'replaced');
    process.env.TMUX=`${dir}/missing,0,0`;
    writeFileSync(kitty,"#!/bin/sh\nprintf '\\033_Gdata\\033\\\\'\n");
    assert.match(image.render(40).join(''),/Image unavailable/);
    delete process.env.TMUX;
    rmSync(file);
    assert.match(image.render(40).join(''),/Image unavailable/);
  }finally{
    if(PATH===undefined) delete process.env.PATH;else process.env.PATH=PATH;
    if(TMUX!==undefined) process.env.TMUX=TMUX;
  }
});
test('model-only frames receive the shared Makefile and five native tools while building a local target',async()=>{
  const requests:Awaited<ReturnType<typeof providerRequest>>[]=[];
  const makefile='verify-local:\n\t@echo verified > result\n';
  const f=fixture([
    async context=>{
      requests.push(await providerRequest(context));
      return fauxAssistantMessage([fauxToolCall('write',{path:'Makefile',content:makefile})],{stopReason:'toolUse'});
    },
    async context=>{
      requests.push(await providerRequest(context));
      return fauxAssistantMessage([fauxToolCall('bash',{command:'make verify-local'})],{stopReason:'toolUse'});
    },
    async context=>{
      requests.push(await providerRequest(context));
      return fauxAssistantMessage('finished');
    }
  ]);
  const p=await Frame.open('minimal-context',f.models,model);
  try {
    const {tools}=paths(p.id);
    assert.deepEqual(JSON.parse(readFileSync(frameSettingsPath(tools),'utf8')),{model:'test/test'});
    const result=await (await p.conversation.submit({type:'input',content:'build a target'},ctx)).wait(ctx);
    assert.equal(result.status,'done',JSON.stringify(result));
    assert.equal(readFileSync(join(tools,'result'),'utf8'),'verified\n');
    for(const request of requests) {
      assert.deepEqual(request.tools,['bash','edit','read','show_image','write']);
      assertPromptOrder(request.system,agentRules,guidance,defaultScope.trim(),sharedMakefile.trim());
      assert.match(request.system,/^listen:$/m);
      assert.doesNotMatch(request.system,/^(help|ask|reason|twitter):/m);
    }
  }finally{await p.close();}
});
test('reopening with selected sources adds only their current references',async()=>{
  const name='selected-context',tools=prepare(name).tools;
  const file=join(tools,'authoring.mk');
  writeFileSync(file,'secret-target-body:\n\t@true\n');
  writeFrameSettings(tools,{model,toolSources:['frame/authoring.mk']});
  const systems:string[]=[];
  const capture=async(context:TranscriptContext)=>{
    systems.push((await providerRequest(context)).system);
    return fauxAssistantMessage('done');
  };
  const f=fixture([capture,capture]);
  let p=await Frame.open(name,f.models,model);
  const submit=async()=>{
    const result=await (await p.conversation.submit({type:'input',content:'check current settings'},ctx)).wait(ctx);
    assert.equal(result.status,'done',JSON.stringify(result));
  };
  try {
    await submit();
    await p.close();
    writeFrameSettings(tools,{model,toolSources:['shared/Makefile']});
    p=await Frame.open(name,f.models,model);
    await submit();
    assert.equal(systems.length,2);
    assertPromptOrder(systems[0],agentRules,guidance,defaultScope.trim(),sharedMakefile.trim(),file);
    assert.doesNotMatch(systems[0],/secret-target-body|shared-tool/);
    assert.ok(!systems[0].includes(join(directory,'shared','Makefile')));
    assertPromptOrder(systems[1],agentRules,guidance,defaultScope.trim(),sharedMakefile.trim());
    assert.doesNotMatch(systems[1],/<tool-sources>/);
    assert.ok(!systems[1].includes(file));
    assert.doesNotMatch(systems[1],/shared-tool/);
  }finally{await p.close();}
});
test('layers hoist guidance and Makefile into context across compaction, reopening and resets',async()=>{
  const storyboard=join(workspace,'eeadwig','storyboard');
  const bare=join(workspace,'eeadwig','bare');
  mkdirSync(storyboard,{recursive:true});
  mkdirSync(bare,{recursive:true});
  const storyboardMake=join(storyboard,'Makefile');
  const bareMake=join(bare,'Makefile');
  writeFileSync(storyboardMake,'storyboard-shot:\n\t@echo rendered > shot-result\n');
  writeFileSync(join(storyboard,'storyboard.md'),'Storyboard layer guidance v1.\n');
  writeFileSync(bareMake,'bare-target:\n\t@true\n');
  const name='layered-context',tools=prepare(name).tools;
  const local=join(tools,'extra.mk');
  writeFileSync(local,'extra:\n\t@true\n');
  writeFrameSettings(tools,{model,layers:['../eeadwig/storyboard','../eeadwig/bare'],toolSources:['frame/extra.mk']});
  const systems:string[]=[];
  const capture=async(context:TranscriptContext)=>{
    systems.push((await providerRequest(context)).system);
    return fauxAssistantMessage('done');
  };
  const f=fixture([
    async context=>{
      systems.push((await providerRequest(context)).system);
      return fauxAssistantMessage([fauxToolCall('bash',{command:`make -f '${storyboardMake}' storyboard-shot`})],{stopReason:'toolUse'});
    },
    capture,
    fauxAssistantMessage('older history summarized'),
    capture,
    capture,
    capture,
    capture
  ]);
  let p=await Frame.open(name,f.models,model);
  const submit=async(content:string)=>{
    const result=await (await p.conversation.submit({type:'input',content},ctx)).wait(ctx);
    assert.equal(result.status,'done',JSON.stringify(result));
  };
  try {
    const lint=await runCli('frame-config-lint',{id:name});
    assert.equal(lint.code,0,lint.stderr);
    await submit('render storyboard');
    assert.equal(readFileSync(join(tools,'shot-result'),'utf8'),'rendered\n');
    for(const content of ['old-history','recent history '.repeat(10000)]) {
      await p.conversation.submit({type:'write',entry:{kind:'fixture',model:[{role:'user',content,timestamp:Date.now()}]}},ctx);
    }
    const compactTask=await p.conversation.compact(undefined,ctx);
    await p.harness.waitForTask(compactTask,ctx);
    await submit('after compaction');
    for(const system of [systems[0],systems[2]]) {
      assertPromptOrder(
        system,
        agentRules,
        guidance,
        'Storyboard layer guidance v1.',
        defaultScope.trim(),
        sharedMakefile.trim(),
        `<storyboard-makefile path="${storyboardMake}">\nstoryboard-shot:\n\t@echo rendered > shot-result\n\n</storyboard-makefile>`,
        `<bare-makefile path="${bareMake}">\nbare-target:\n\t@true\n\n</bare-makefile>`,
        local
      );
    }
    writeFileSync(join(storyboard,'storyboard.md'),'Storyboard layer guidance v2.\n');
    writeFileSync(storyboardMake,'storyboard-v2:\n\t@true\n');
    await p.close();
    p=await Frame.open(name,f.models,model);
    await submit('after reopen');
    assertPromptOrder(
      systems[3],
      agentRules,
      guidance,
      'Storyboard layer guidance v2.',
      defaultScope.trim(),
      sharedMakefile.trim(),
      `<storyboard-makefile path="${storyboardMake}">\nstoryboard-v2:\n\t@true\n\n</storyboard-makefile>`,
      local
    );
    assert.doesNotMatch(systems[3],/Storyboard layer guidance v1\.|storyboard-shot:/);
    writeFrameSettings(tools,{model,layers:['../eeadwig/bare']});
    await p.operation({op:'new'});
    await submit('after new with bare only');
    assertPromptOrder(systems[4],agentRules,guidance,defaultScope.trim(),sharedMakefile.trim(),`<bare-makefile path="${bareMake}">`);
    assert.doesNotMatch(systems[4],/Storyboard layer guidance|storyboard-makefile|<tool-sources>/);
    writeFrameSettings(tools,{model});
    await p.close();
    p=await Frame.open(name,f.models,model);
    await submit('after removing layers');
    assertPromptOrder(systems[5],agentRules,guidance,defaultScope.trim(),sharedMakefile.trim());
    assert.doesNotMatch(systems[5],/bare-makefile|storyboard-makefile|Storyboard layer guidance/);
  }finally{await p.close();}
});
test('reopening an older frame puts agent rules before the existing frame sections',async()=>{
  const f=fixture([async context=>{
    const {system}=await providerRequest(context);
    assertPromptOrder(system,agentRules,guidance,defaultScope.trim(),sharedMakefile.trim());
    assert.doesNotMatch(system,/previous frame guidance/);
    return fauxAssistantMessage('done');
  }]);
  let p=await Frame.open('older-frame',f.models,model);
  try {
    const id=p.conversation.id;
    const sections={'frame-guidance':'previous frame guidance','frame-scope':defaultScope.trim()};
    await p.conversation.submit({type:'write',entry:{kind:'fixture',model:[{role:'system',content:'',sections,timestamp:Date.now()}]}},ctx);
    await p.close();
    p=await Frame.open('older-frame',f.models,model);
    assert.equal(p.conversation.id,id);
    assert.equal((await (await p.conversation.submit({type:'input',content:'continue'},ctx)).wait(ctx)).status,'done');
  }finally{await p.close();}
});
test('agent rules precede frame guidance and the active scope after compaction and reopening',async()=>{
  const a=prepare('instructions-a'),b=prepare('instructions-b');
  assert.equal(readFileSync(join(a.tools,'SCOPE.md'),'utf8'),defaultScope);
  writeFileSync(join(a.tools,'SCOPE.md'),'alpha-only-instructions');
  writeFileSync(join(b.tools,'SCOPE.md'),'beta-only-instructions');
  const verify=(scope:string)=>async(context:TranscriptContext)=>{
    const request=await providerRequest(context);
    assertPromptOrder(request.system,agentRules,guidance,scope,sharedMakefile.trim());
    assert.deepEqual(request.system.match(/(?:alpha-only|beta-only|changed-alpha)-instructions/g),[scope]);
    return fauxAssistantMessage('instructions verified');
  };
  const f=fixture([fauxAssistantMessage('older history summarized'),verify('alpha-only-instructions'),verify('alpha-only-instructions'),verify('changed-alpha-instructions')]);
  let p=await Frame.open('instructions-a',f.models,model);
  const q=await Frame.open('instructions-b',fixture([verify('beta-only-instructions')]).models,model);
  try {
    for(const content of ['old-history-marker','recent history '.repeat(10000)])await p.conversation.submit({type:'write',entry:{kind:'fixture',model:[{role:'user',content,timestamp:Date.now()}]}},ctx);
    const task=await p.conversation.compact(undefined,ctx);await p.harness.waitForTask(task,ctx);
    assert.ok((await p.conversation.context(ctx)).head);
    assert.equal((await (await p.conversation.submit({type:'input',content:'after compaction'},ctx)).wait(ctx)).status,'done');
    writeFileSync(join(a.tools,'SCOPE.md'),'changed-alpha-instructions');
    assert.equal((await (await p.conversation.submit({type:'input',content:'same process'},ctx)).wait(ctx)).status,'done');
    assert.equal((await (await q.conversation.submit({type:'input',content:'other frame'},ctx)).wait(ctx)).status,'done');
    await p.close();
    p=await Frame.open('instructions-a',f.models,model);
    assert.equal((await (await p.conversation.submit({type:'input',content:'reopened'},ctx)).wait(ctx)).status,'done');
  }finally{await p.close();await q.close();}
});
test('unreadable instructions fail without retaining the lock',async()=>{
  const dirs=prepare('instructions-invalid');const file=join(dirs.tools,'SCOPE.md');
  rmSync(file);mkdirSync(file);
  await assert.rejects(Frame.open('instructions-invalid',fixture().models,model),/EISDIR/);
  rmSync(file,{recursive:true});writeFileSync(file,'');
  const f=fixture();const p=await Frame.open('instructions-invalid',f.models,model);
  try {assert.equal(f.faux.state.callCount,0);}finally{await p.close();}
});
test('isolated tools, durable conversation and lifetime lock',async()=>{
  const a=fixture([fauxAssistantMessage('alpha answer')]);
  const b=fixture([fauxAssistantMessage('beta answer')]);
  const alpha=await Frame.open('alpha',a.models,model);const beta=await Frame.open('beta',b.models,model);
  try {
    await assert.rejects(Frame.open('alpha',a.models,model),/already running/);
    const sub=await alpha.conversation.submit({type:'input',content:'first'},ctx);await sub.wait(ctx);
    assert.doesNotMatch(JSON.stringify(await beta.operation({op:'capture'})),/alpha answer/);
    assert.notEqual(paths('alpha').tools,paths('beta').tools);
    for(const name of ['alpha','beta']) {
      const p=paths(name);assert.equal(p.state,join(p.tools,'.state'));
      for(const file of ['durable.sqlite','lock.sqlite'])assert.ok(existsSync(join(p.state,file)));
    }
    await alpha.close();
    const result=await (await beta.conversation.submit({type:'input',content:'still here'},ctx)).wait(ctx);assert.equal(result.status,'done');
    const revived=await Frame.open('alpha',fixture().models,model);
    try {assert.ok(JSON.stringify(await revived.operation({op:'capture'})).includes('alpha answer'));}finally{await revived.close();}
  } finally {await alpha.close();await beta.close();}
});
test('model and thinking selection preserve opt-ins across reopening',async()=>{
  const name='selection-settings',alternate={provider:'test',modelId:'selection-alternate'};
  const provider=fauxProvider({provider:'test',models:[{id:model.modelId,reasoning:true},{id:alternate.modelId,reasoning:true}]});
  const models=createModels();models.setProvider(provider.provider);
  const tools=prepare(name).tools;
  const optIns={layers:['../eeadwig/selection-layer'],toolSources:['frame/Makefile']};
  const selectionLayer=join(workspace,'eeadwig','selection-layer');
  mkdirSync(selectionLayer,{recursive:true});
  writeFileSync(join(selectionLayer,'Makefile'),'selection-target:\n\t@true\n');
  writeFrameSettings(tools,{model,...optIns});
  const frame=await Frame.open(name,models,model);
  const id=frame.conversation.id;
  try {
    await frame.operation({op:'model',...alternate});
    assert.deepEqual(readFrameSettings(tools),{model:alternate,...optIns});
  } finally {await frame.close();}
  const reopened=await Frame.open(name,models,model);
  try {
    assert.equal(reopened.conversation.id,id);
    assert.deepEqual((await reopened.conversation.agent(ctx)).model,alternate);
    assert.equal(provider.state.callCount,0);
  } finally {await reopened.close();}
});
test('CLI frame IDs route explicitly and reject invalid IDs',async()=>{
  const current=await Frame.open('id-current',fixture().models,model);
  const receiver=await Frame.open('id-receiver',fixture().models,model);
  try {
    const explicit=await runCli('frame-config-lint',{id:receiver.id,PHILBY_FRAME:current.id});
    assert.equal(explicit.code,0,explicit.stderr);
    assert.match(explicit.stdout,/Frame id-receiver configuration valid\./);
    const inferred=await runCli('frame-config-lint',{PHILBY_FRAME:current.id});
    assert.equal(inferred.code,0,inferred.stderr);
    assert.match(inferred.stdout,/Frame id-current configuration valid\./);
    const invalid=await runCli('frame-config-lint',{id:'../id-receiver',PHILBY_FRAME:current.id});
    assert.notEqual(invalid.code,0);
    assert.match(invalid.stderr,/Frame ID must be/);
    const unknown=await runCli('nonexistent',{id:receiver.id});
    assert.notEqual(unknown.code,0);
    assert.match(unknown.stderr,/Unknown command: nonexistent/);
  } finally {await current.close();await receiver.close();}
});
test('close preserves queued work',async()=>{
  const f=fixture([fauxAssistantMessage('slow answer '.repeat(100)),fauxAssistantMessage('queued answer')],10);
  const p=await Frame.open('queue',f.models,model);
  await p.operation({op:'input',id:'one',content:'first'});
  await until(()=>f.faux.state.callCount>0);
  await p.operation({op:'input',id:'two',content:'second'});
  await p.close();
  const q=await Frame.open('queue',fixture([fauxAssistantMessage('resumed'),fauxAssistantMessage('follow up')]).models,model);
  try {await q.conversation.waitForIdle(ctx);const text=JSON.stringify(await q.operation({op:'capture'}));assert.ok(text.includes('second'));}finally{await q.close();}
});
test('unsafe side effect interrupted by close is not repeated',async()=>{
  const file=join(directory,'effect');
  const f=fixture([fauxAssistantMessage([fauxToolCall('bash',{command:`echo once >> '${file}'; sleep 30`})],{stopReason:'toolUse'})]);
  const p=await Frame.open('unsafe',f.models,model);
  await p.operation({op:'input',content:'do side effect'});
  await until(()=>{try{return readFileSync(file,'utf8').includes('once');}catch{return false;}});
  await p.close();
  const q=await Frame.open('unsafe',fixture([fauxAssistantMessage('inspect interrupted call')]).models,model);
  try {await q.conversation.waitForIdle(ctx);assert.equal(readFileSync(file,'utf8'),'once\n');assert.match(JSON.stringify(await q.operation({op:'capture'})),/interrupt/i);}finally{await q.close();}
});
test('native tools use frame cwd and shared Make capabilities',async()=>{
  const module=join(directory,'shared','ocr');
  mkdirSync(module);
  writeFileSync(join(module,'Makefile'),'run:\n\t@pwd > ocr-result\n');
  const f=fixture([fauxAssistantMessage([fauxToolCall('bash',{command:'make -f "$PHILBY_ROOT/shared/Makefile" ocr'})],{stopReason:'toolUse'}),fauxAssistantMessage('tools verified')]);
  const p=await Frame.open('tools',f.models,model);
  try {
    const result=await (await p.conversation.submit({type:'input',content:'tools'},ctx)).wait(ctx);
    assert.equal(result.status,'done');
    const tools=paths('tools').tools;
    assert.equal(fs.realpathSync(readFileSync(join(tools,'ocr-result'),'utf8').trim()),fs.realpathSync(tools));
  }finally{await p.close();}
});
test('stop preserves follow-ups without automatically restarting them',async()=>{
  const f=fixture([fauxAssistantMessage('slow '.repeat(100)),fauxAssistantMessage('next response'),fauxAssistantMessage('still available')],10);
  const p=await Frame.open('stop',f.models,model);
  try {
    await p.operation({op:'input',content:'first'});await until(()=>f.faux.state.callCount===1);
    await p.operation({op:'input',content:'follow-up'});await p.operation({op:'stop'});
    assert.equal(f.faux.state.callCount,1);
    assert.ok((await p.harness.inspect(ctx)).submissions.some(s=>s.status==='queued' && s.type==='input'));
    assert.equal((await (await p.conversation.submit({type:'input',content:'continue'},ctx)).wait(ctx)).status,'done');
  }finally{await p.close();}
});
test('SIGKILL releases lifetime lock and unsafe tool intent recovers without replay',async()=>{
  const file=join(directory,'crash-effect');
  const moduleUrl=new URL('../src/frame.js',import.meta.url).href;
  const script=`import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
    const {Frame}=await import(${JSON.stringify(moduleUrl)});
    const f=fauxProvider({provider:'test',models:[{id:'test'}]});
    f.setResponses([fauxAssistantMessage([fauxToolCall('bash',{command:${JSON.stringify(`echo once >> '${file}'; sleep 1`)}})],{stopReason:'toolUse'})]);
    const m=createModels();m.setProvider(f.provider);
    const p=await Frame.open('crash',m,{provider:'test',modelId:'test'});
    await p.operation({op:'input',content:'side effect'});`;
  const child=spawn(process.execPath,['--input-type=module','-e',script],{env:process.env,stdio:'ignore'});
  try {
    await until(()=>{try{return readFileSync(file,'utf8')==='once\n';}catch{return false;}});
    const exited=new Promise(r=>child.once('exit',r));child.kill('SIGKILL');await exited;
    const p=await Frame.open('crash',fixture([fauxAssistantMessage('inspect before retry')]).models,model);
    try {await p.conversation.waitForIdle(ctx);assert.equal(readFileSync(file,'utf8'),'once\n');assert.match(JSON.stringify(await p.operation({op:'capture'})),/interrupt/i);}finally{await p.close();}
  }finally{child.kill('SIGKILL');}
});


test('new reloads instructions, sources, settings and tool environment only at the session boundary',async()=>{
  const requests:Awaited<ReturnType<typeof providerRequest>>[]=[];
  const response=async(context:TranscriptContext)=>{
    requests.push(await providerRequest(context));
    return fauxAssistantMessage('done');
  };
  const f=fixture([response,response,response,response]);
  const alternate={provider:'reload-model',modelId:'other'};
  const other=fauxProvider({provider:alternate.provider,models:[{id:alternate.modelId}],tokensPerSecond:10000});
  other.setResponses([response,response]);
  f.models.setProvider(other.provider);
  const tools=prepare('reload-session').tools;
  const scope=join(tools,'SCOPE.md'),source=join(tools,'local.mk');
  writeFileSync(source,'local:\n\t@true\n');
  writeFileSync(join(tools,'.env.schema'),'# @defaultRequired=false\n\n# @sensitive=false @type=string\nRELOAD_VALUE=before\n');
  const p=await Frame.open('reload-session',f.models,model);
  const submit=async()=>assert.equal((await (await p.conversation.submit({type:'input',content:'inspect'},ctx)).wait(ctx)).status,'done');
  try {
    await submit();
    writeFileSync(join(directory,'AGENTS.md'),'Reloaded agent rules.');
    writeFileSync(join(directory,'FRAME.md'),guidance+'\nReloaded shared instructions.');
    writeFileSync(scope,'Reloaded frame scope.');
    writeFileSync(join(directory,'shared','Makefile'),sharedMakefile+'reload-probe:\n');
    writeFileSync(join(tools,'.env'),'RELOAD_VALUE=after\n');
    writeFrameSettings(tools,{model:alternate,thinkingLevel:'high',toolSources:['frame/local.mk']});
    await submit();
    assert.equal(requests[0].system,requests[1].system);
    const oldEnv=p.env;
    let value='';
    const before=await oldEnv.exec('printf "%s" "$RELOAD_VALUE"',{onOutput:text=>{value+=text;}},ctx);
    assert.ok(before.ok);
    assert.equal(value,'before');
    await p.operation({op:'new'});
    assert.notEqual(p.env,oldEnv);
    assert.deepEqual((await p.conversation.agent(ctx)).model,alternate);
    assert.equal((await p.conversation.agent(ctx)).thinkingLevel,'high');
    const env=await p.env.exec('printf "%s" "$RELOAD_VALUE"',{onOutput:text=>assert.equal(text,'after')},ctx);
    assert.ok(env.ok);
    if(env.ok) assert.equal(env.value.exitCode,0);
    await submit();
    await submit();
    assert.equal(requests[2].system,requests[3].system);
    assertPromptOrder(requests[2].system,'Reloaded agent rules.','Reloaded shared instructions.','Reloaded frame scope.','reload-probe:',source);
    assert.ok(!requests[2].system.includes(agentRules));
    writeFrameSettings(tools,{model});
    await p.operation({op:'new'});
    await submit();
    assert.doesNotMatch(requests[4].system,/local\.mk/);
  }finally{
    writeFileSync(join(directory,'AGENTS.md'),agentRules);
    writeFileSync(join(directory,'FRAME.md'),guidance);
    writeFileSync(join(directory,'shared','Makefile'),sharedMakefile);
    await p.close();
  }
});
test('new validates configuration before clearing history or the current environment',async()=>{
  const f=fixture();
  const p=await Frame.open('reload-invalid',f.models,model);
  try {
    await (await p.conversation.submit({type:'input',content:'preserved question'},ctx)).wait(ctx);
    const before=await p.operation({op:'capture',all:true});
    const env=p.env;
    const tools=paths(p.id).tools;
    const settingsFile=frameSettingsPath(tools);
    const invalid=[
      {file:settingsFile,content:JSON.stringify({model:'invalid'}),error:/Invalid frame settings/},
      {file:settingsFile,content:JSON.stringify({model:'missing/model'}),error:/model unavailable/},
      {file:settingsFile,content:JSON.stringify({model:'test/test',layers:['../eeadwig/missing']}),error:/Layer directory is missing/},
      {file:settingsFile,content:JSON.stringify({model:'test/test',toolSources:['frame/missing.mk']}),error:/file is missing/},
      {file:join(tools,'.env.schema'),content:'# @defaultRequired=true\n\nRELOAD_REQUIRED=\n',error:/Varlock configuration is invalid/}
    ];
    for(const item of invalid) {
      const original=readFileSync(item.file,'utf8');
      writeFileSync(item.file,item.content);
      await assert.rejects(p.operation({op:'new'}),item.error);
      writeFileSync(item.file,original);
      assert.deepEqual(await p.operation({op:'capture',all:true}),before);
      assert.equal(p.env,env);
    }
    for(const file of [join(directory,'AGENTS.md'),join(tools,'SCOPE.md')]) {
      const original=readFileSync(file,'utf8');
      rmSync(file);
      try {await assert.rejects(p.operation({op:'new'}),/ENOENT/);}
      finally {writeFileSync(file,original);}
      assert.deepEqual(await p.operation({op:'capture',all:true}),before);
      assert.equal(p.env,env);
    }
    await p.operation({op:'new'});
  }finally{await p.close();}
});
test('new waits for the agent settings document before finishing the reset transaction',async t=>{
  const p=await Frame.open('new-slow-settings',fixture().models,model);
  const commit=p.conversation.commit.bind(p.conversation);
  try {
    t.mock.method(p.conversation,'commit',(change:(tx:Tx)=>Promise<void>,context:typeof ctx)=>commit(async tx=>{
      const doc=tx.doc;
      t.mock.method(tx,'doc',async (token:unknown,...args:unknown[])=>{
        if(token===AgentDoc) await new Promise<void>(resolve=>setImmediate(resolve));
        return Reflect.apply(doc,tx,[token,...args]);
      });
      return change(tx);
    },context));
    writeFrameSettings(paths(p.id).tools,{model,thinkingLevel:'high'});
    await p.operation({op:'new'});
    assert.equal((await p.conversation.agent(ctx)).thinkingLevel,'high');
    assert.deepEqual((await p.conversation.context(ctx)).entries.map(entry=>entry.kind),['pi.reset']);
  } finally {t.mock.restoreAll();await p.close();}
});
test('new session starts fresh context while preserving files and history',async()=>{
  const f=fixture([
    fauxAssistantMessage('first session answer'),
    async(context:TranscriptContext)=>{
      const supplied=JSON.stringify(context);
      assert.ok(!supplied.includes('first question'));
      return fauxAssistantMessage('second session answer');
    }
  ]);
  const p=await Frame.open('new-session',f.models,model);
  try {
    const conversationId=p.conversation.id;
    const file=join(paths('new-session').tools,'kept.txt');
    writeFileSync(file,'saved work');
    const agent=await p.conversation.agent(ctx);
    await (await p.conversation.submit({type:'input',content:'first question'},ctx)).wait(ctx);
    await p.conversation.commit(async tx=>{for(let i=0;i<105;i++)await tx.appendEntry(p.conversation.id,{kind:'test.archive',data:{i}});},ctx);
    const before=await p.operation({op:'capture',all:true}) as any[];
    assert.ok(before.length>100);
    await p.operation({op:'new'});
    const after=await p.conversation.context(ctx);
    assert.equal(after.entries.length,1);
    assert.equal(after.entries[0].kind,'pi.reset');
    assert.deepEqual((await p.conversation.agent(ctx)).model,agent.model);
    assert.equal(p.conversation.id,conversationId);
    assert.equal(readFileSync(file,'utf8'),'saved work');
    assert.deepEqual((await p.operation({op:'capture',all:true}) as any[]).slice(0,before.length),before);
    await (await p.conversation.submit({type:'input',content:'second question'},ctx)).wait(ctx);
  }finally{await p.close();}
});
test('new session cancels active tools and queued follow-ups and steering',async()=>{
  const releaseFile=join(directory,'new-release');
  const effectFile=join(directory,'new-effect');
  const f=fixture([
    fauxAssistantMessage([
      fauxToolCall('bash',{command:`echo started >> '${effectFile}'; while [ ! -f '${releaseFile}' ]; do sleep .02; done; echo finished >> '${effectFile}'`})
    ],{stopReason:'toolUse'}),
    fauxAssistantMessage('fresh work done')
  ]);
  const p=await Frame.open('new-busy',f.models,model);
  try {
    const submission=await p.conversation.submit({type:'input',content:'slow work',requestId:'active-before-reset'},ctx);
    await until(()=>existsSync(effectFile));
    const followUp=await p.conversation.submit({type:'input',content:'old follow-up',requestId:'follow-up-before-reset',whenBusy:'followUp'},ctx);
    const steering=await p.conversation.submit({type:'input',content:'old steering',requestId:'steering-before-reset',whenBusy:'steer'},ctx);
    assert.deepEqual(await request(p.id,{op:'new'}),{reset:true});
    for(const pending of [submission,followUp,steering]) {
      const result=await pending.wait(ctx);
      assert.ok(result.status==='unanswered');
      assert.equal(result.reason,'aborted');
    }
    writeFileSync(releaseFile,'go');
    assert.equal(readFileSync(effectFile,'utf8'),'started\n');
    assert.equal((await p.harness.inspect(ctx)).tasks.length,0);
    assert.deepEqual((await p.operation({op:'capture'}) as any[]).map(entry=>entry.kind),['pi.reset']);
    await p.operation({op:'input',content:'fresh work'});
    await p.conversation.waitForIdle(ctx);
    const current=JSON.stringify(await p.operation({op:'capture'}));
    assert.match(current,/fresh work done/);
    assert.doesNotMatch(current,/slow work|old follow-up|old steering/);
    assert.equal(readFileSync(effectFile,'utf8'),'started\n');
    assert.equal(f.faux.state.callCount,2);
  }finally{await p.close();}
});
test('new session persists across frame reopen',async()=>{
  const f=fixture([
    fauxAssistantMessage('old session'),
    fauxAssistantMessage('new session')
  ]);
  let p=await Frame.open('new-persist',f.models,model);
  try {
    await (await p.conversation.submit({type:'input',content:'old question'},ctx)).wait(ctx);
    await p.operation({op:'new'});
    await (await p.conversation.submit({type:'input',content:'new question'},ctx)).wait(ctx);
  }finally{await p.close();}
  p=await Frame.open('new-persist',f.models,model);
  try {
    const context=await p.conversation.context(ctx);
    const texts=context.messages.map(m=>m.role==='user'||m.role==='assistant'?String(m.content):'').join(' ');
    assert.ok(!texts.includes('old question'));
    assert.ok(texts.includes('new question'));
  }finally{await p.close();}
});
test('new session cancels queued inputs while preserving request identities across reopening',async()=>{
  const f=fixture([fauxAssistantMessage('fresh done'),fauxAssistantMessage('reopened done')]);
  let p=await Frame.open('new-queued',f.models,model);
  let queuedId:number;
  try {
    await p.conversation.commit(async tx=>{
      const inbox=await tx.doc(InboxDoc,p.conversation.id);
      const submission=await tx.createSubmission({conversationId:p.conversation.id,type:'input',status:'queued',requestId:'queued-before-reset'});
      queuedId=submission.id;
      inbox.items.push({id:submission.id,mode:'followUp',content:'queued before reset'});
    },ctx);
    await p.operation({op:'new'});
    assert.equal(f.faux.state.callCount,0);
    const retried=await p.conversation.submit({type:'input',content:'queued before reset',requestId:'queued-before-reset'},ctx);
    assert.equal(retried.id,queuedId!);
    const result=await retried.wait(ctx);
    assert.ok(result.status==='unanswered');
    assert.equal(result.reason,'aborted');
    assert.deepEqual((await p.operation({op:'capture'}) as any[]).map(entry=>entry.kind),['pi.reset']);
    await p.operation({op:'input',content:'fresh after cancellation'});
    await p.conversation.waitForIdle(ctx);
    assert.equal(f.faux.state.callCount,1);
  }finally{await p.close();}
  p=await Frame.open('new-queued',f.models,model);
  try {
    const retried=await p.conversation.submit({type:'input',content:'queued before reset',requestId:'queued-before-reset'},ctx);
    assert.equal(retried.id,queuedId!);
    assert.equal((await retried.wait(ctx)).status,'unanswered');
    assert.equal(f.faux.state.callCount,1);
    await p.operation({op:'input',content:'fresh after reopen'});
    await p.conversation.waitForIdle(ctx);
    assert.equal(f.faux.state.callCount,2);
    const current=JSON.stringify(await p.operation({op:'capture'}));
    assert.match(current,/fresh after cancellation/);
    assert.match(current,/fresh after reopen/);
    assert.doesNotMatch(current,/queued before reset/);
  }finally{await p.close();}
});
test('new session waits for in-flight input and admits later input into fresh context',{timeout:10000},async(t)=>{
  const f=fixture([fauxAssistantMessage('first response'),fauxAssistantMessage('second response')]);
  const p=await Frame.open('new-input-race',f.models,model);
  const submit=p.conversation.submit.bind(p.conversation);
  let entered=false;
  let release!:()=>void;
  const released=new Promise<void>(resolve=>{release=resolve;});
  try {
    t.mock.method(p.conversation,'submit',async(draft:SubmissionDraft,context:typeof ctx)=>{
      if(draft.requestId==='reset-in-flight') {
        entered=true;
        await released;
      }
      return submit(draft,context);
    });
    const input=p.operation({op:'input',content:'in-flight before reset',id:'reset-in-flight'});
    await until(()=>entered);
    let finished=false;
    const reset=p.operation({op:'new'}).then(result=>{finished=true;return result;});
    const fresh=p.operation({op:'input',content:'input after reset request',id:'reset-fresh-input'});
    await Promise.resolve();
    assert.equal(finished,false);
    release();
    await Promise.all([input,reset,fresh]);
    await p.conversation.waitForIdle(ctx);
    const current=JSON.stringify(await p.operation({op:'capture'}));
    assert.match(current,/input after reset request/);
    assert.doesNotMatch(current,/in-flight before reset/);
    assert.equal((await p.harness.inspect(ctx)).tasks.length,0);
  }finally{release();t.mock.restoreAll();await p.close();}
});
test('listen surfaces build failure without writing to the conversation and command writes reach the model',async()=>{
  const transcribeDir=join(directory,'shared','transcribe');
  mkdirSync(transcribeDir,{recursive:true});
  writeFileSync(join(transcribeDir,'Makefile'),'build:\n\t@echo "transcribe build failed" >&2; exit 1\n');
  const seen:string[][]=[];
  const f=fixture([
    async context=>{
      const payload=await providerRequest(context);
      seen.push(context.messages.filter(m=>m.role==='user').map(m=>String(m.content)));
      assert.ok(payload.system.includes(guidance));
      return fauxAssistantMessage('noted');
    }
  ]);
  const p=await Frame.open('listen-awareness',f.models,model);
  try {
    await assert.rejects(p.operation({op:'listen'}),/transcribe build failed/);
    assert.deepEqual(await p.operation({op:'capture'}),[]);
    await p.conversation.submit({
      type:'write',
      entry:{kind:'philby.command',data:{command:'/listen',name:'listen',pane:'%9',log:'panes/listen/out.log',started:true},model:[{role:'user',content:'User ran /listen. Pane listen (%9) started (log: panes/listen/out.log).',timestamp:Date.now()}]}
    },ctx);
    assert.equal(f.faux.state.callCount,0);
    assert.equal((await (await p.conversation.submit({type:'input',content:'summarize the recording'},ctx)).wait(ctx)).status,'done');
    assert.deepEqual(seen,[['User ran /listen. Pane listen (%9) started (log: panes/listen/out.log).','summarize the recording']]);
  } finally {
    rmSync(transcribeDir,{recursive:true,force:true});
    await p.close();
  }
});
test('git-commit appends commits passively to context without triggering a turn',async()=>{
  const seen:string[][]=[];
  const f=fixture([
    async context=>{
      seen.push(context.messages.filter(m=>m.role==='user').map(m=>String(m.content)));
      return fauxAssistantMessage('acknowledged');
    }
  ]);
  const p=await Frame.open('git-commit-context',f.models,model);
  try {
    assert.deepEqual(await p.operation({op:'git-commit',commits:[]}),{recorded:false});
    assert.deepEqual(await p.operation({op:'git-commit',commits:['a1b2c3d Define frame scope']}),{recorded:true});
    assert.deepEqual(await p.operation({op:'git-commit',repo:'/repo/target',commits:['d4e5f6a Add Makefile','9876543 Publish wiki']}),{recorded:true});
    assert.equal(f.faux.state.callCount,0);
    assert.equal((await (await p.conversation.submit({type:'input',content:'next step'},ctx)).wait(ctx)).status,'done');
    assert.deepEqual(seen,[[
      'User committed in /git: a1b2c3d Define frame scope',
      'User committed in /git (/repo/target):\nd4e5f6a Add Makefile\n9876543 Publish wiki',
      'next step'
    ]]);
  } finally {
    await p.close();
  }
});
test.after(()=>rmSync(workspace,{recursive:true,force:true}));
