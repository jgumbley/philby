import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const directory=mkdtempSync(join(tmpdir(),'philby-frame-config-'));
process.env.PHILBY_ROOT=directory;
mkdirSync(join(directory,'shared'));
writeFileSync(join(directory,'.env.schema'),'# @defaultRequired=false\n');
cpSync(new URL('../../shared/frame.env.schema',import.meta.url),join(directory,'shared','frame.env.schema'));
const {readFrameSettings,writeFrameSettings,resolveToolSources}=await import('../src/frame-config.js');
const model={provider:'test',modelId:'owner/model'};

function frame(name:string) {
  const path=join(directory,name);mkdirSync(path);return path;
}

test('frame settings persist model and explicit thinking through the standard schema',()=>{
  const path=frame('roundtrip');
  assert.equal(readFrameSettings(path),undefined);
  writeFrameSettings(path,{model,thinkingLevel:'high'});
  assert.deepEqual(readFrameSettings(path),{model,thinkingLevel:'high'});
  assert.equal(statSync(join(path,'frame.env')).mode & 0o777,0o600);
  writeFrameSettings(path,{model});
  assert.deepEqual(readFrameSettings(path),{model});
  assert.deepEqual(readdirSync(path),['frame.env']);
});

test('model-only settings write only the model',()=>{
  const path=frame('model-default');
  const file=join(path,'frame.env');
  for(const thinking of ['','FRAME_THINKING_LEVEL=\n']) {
    writeFileSync(file,`FRAME_MODEL=test/owner/model\n${thinking}`);
    const settings=readFrameSettings(path)!;
    assert.deepEqual(settings,{model});
    writeFrameSettings(path,settings);
    assert.equal(readFileSync(file,'utf8'),'FRAME_MODEL="test/owner/model"\n');
  }
});

test('frame settings round-trip selected sources and memory when the model is updated',()=>{
  const path=frame('source selections');
  const file=join(path,'frame.env');
  writeFileSync(file,'FRAME_MODEL=test/owner/model\nFRAME_MEMORY=true\nFRAME_TOOL_SOURCES="shared/tool.mk  frame/Makefile shared/tool.mk"\n');
  writeFileSync(join(directory,'shared','tool.mk'),'');
  writeFileSync(join(path,'Makefile'),'');
  const settings=readFrameSettings(path)!;
  assert.deepEqual(settings,{model,memory:true,toolSources:['shared/tool.mk','frame/Makefile']});
  assert.deepEqual(resolveToolSources(path,settings.toolSources),[join(directory,'shared','tool.mk'),join(path,'Makefile')]);
  const updated={...settings,model:{provider:'other',modelId:'another'}};
  writeFrameSettings(path,updated);
  assert.deepEqual(readFrameSettings(path),updated);
  assert.doesNotMatch(readFileSync(file,'utf8'),/FRAME_THINKING_LEVEL/);
  for(const invalid of ['frame/absent.mk','shared','frame/','/etc/Makefile','other/Makefile','frame/../shared/tool.mk']) {
    assert.throws(()=>resolveToolSources(path,[invalid]),/FRAME_TOOL_SOURCES/);
  }
});

test('saved frames with a retired messaging preference retain their active settings',()=>{
  const path=frame('legacy-messaging');
  const file=join(path,'frame.env');
  for(const value of ['true','false']) {
    const source=`FRAME_MODEL=test/owner/model\nFRAME_MESSAGING=${value}\nFRAME_THINKING_LEVEL=high\n`;
    writeFileSync(file,source);
    assert.deepEqual(readFrameSettings(path),{model,thinkingLevel:'high'});
    assert.equal(readFileSync(file,'utf8'),source);
  }
});

test('invalid updates preserve the previous settings file',()=>{
  const path=frame('invalid-update');
  writeFrameSettings(path,{model});
  const previous=readFileSync(join(path,'frame.env'),'utf8');
  for(const settings of [{model:{provider:'bad provider',modelId:'model'}},{model,thinkingLevel:'invented'},{model:{provider:'test',modelId:'invalid"quote'}}]) {
    assert.throws(()=>writeFrameSettings(path,settings as Parameters<typeof writeFrameSettings>[1]));
    assert.equal(readFileSync(join(path,'frame.env'),'utf8'),previous);
    assert.deepEqual(readdirSync(path),['frame.env']);
  }
});

test('present malformed frame settings fail instead of becoming a missing file',()=>{
  const path=frame('invalid-read');
  for(const source of ['', 'FRAME_MODEL=invalid\n', 'FRAME_MODEL=test/model\nFRAME_THINKING_LEVEL=unknown\n', 'FRAME_MODEL=test/model\nUNRECOGNIZED=secret-marker\n', 'FRAME_MODEL=test/one\nFRAME_MODEL=test/two\n', 'FRAME_MODEL=test/model\ninvalid syntax\n', 'FRAME_MODEL=test/model\nFRAME_MESSAGING=invalid\n']) {
    writeFileSync(join(path,'frame.env'),source);
    assert.throws(()=>readFrameSettings(path),error=>error instanceof Error && !error.message.includes('secret-marker'));
  }
});

test('saved frame settings ignore ambient overrides and tool environment files',()=>{
  const path=frame('isolated');
  const before={model:process.env.FRAME_MODEL,thinking:process.env.FRAME_THINKING_LEVEL};
  process.env.FRAME_MODEL='ambient/other';process.env.FRAME_THINKING_LEVEL='max';
  const toolSource='FRAME_MODEL=tools/other\nPRIVATE_TOKEN=secret-marker\n';
  writeFileSync(join(path,'.env'),toolSource);
  try {
    writeFrameSettings(path,{model});
    assert.deepEqual(readFrameSettings(path),{model});
    assert.equal(readFileSync(join(path,'.env'),'utf8'),toolSource);
  } finally {
    if(before.model===undefined)delete process.env.FRAME_MODEL;else process.env.FRAME_MODEL=before.model;
    if(before.thinking===undefined)delete process.env.FRAME_THINKING_LEVEL;else process.env.FRAME_THINKING_LEVEL=before.thinking;
  }
});

test('frame settings are literal dotenv values without resolver or interpolation execution',()=>{
  const path=frame('literal');
  writeFileSync(join(path,'frame.env'),'# @type=number\nFRAME_MODEL="test/${OTHER}"\nFRAME_THINKING_LEVEL=low\n');
  assert.deepEqual(readFrameSettings(path),{model:{provider:'test',modelId:'${OTHER}'},thinkingLevel:'low'});
});

test.after(()=>rmSync(directory,{recursive:true,force:true}));
