import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const workspace=mkdtempSync(join(tmpdir(),'philby-frame-config-'));
const directory=join(workspace,'philby');
process.env.PHILBY_ROOT=directory;
mkdirSync(join(directory,'shared'),{recursive:true});
writeFileSync(join(directory,'.env.schema'),'# @defaultRequired=false\n');
const {frameSettingsPath,readFrameSettings,writeFrameSettings,resolveLayers,resolveToolSources}=await import('../src/frame-config.js');
const model={provider:'test',modelId:'owner/model'};

function frame(name:string) {
  const path=join(directory,name);mkdirSync(join(path,'.state'),{recursive:true});return path;
}

test('frame settings persist model and explicit thinking in .state/settings.json',()=>{
  const path=frame('roundtrip');
  const file=frameSettingsPath(path);
  assert.equal(readFrameSettings(path),undefined);
  writeFrameSettings(path,{model,thinkingLevel:'high'});
  assert.deepEqual(readFrameSettings(path),{model,thinkingLevel:'high'});
  assert.equal(statSync(file).mode & 0o777,0o600);
  writeFrameSettings(path,{model});
  assert.deepEqual(readFrameSettings(path),{model});
  assert.deepEqual(readdirSync(dirname(file)),['settings.json']);
  assert.deepEqual(readdirSync(path),['.state']);
});

test('model-only settings write only the model',()=>{
  const path=frame('model-default');
  const file=frameSettingsPath(path);
  writeFileSync(file,JSON.stringify({model:'test/owner/model'}));
  const settings=readFrameSettings(path)!;
  assert.deepEqual(settings,{model});
  writeFrameSettings(path,settings);
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),{model:'test/owner/model'});
});

test('frame settings round-trip selected sources when the model is updated',()=>{
  const path=frame('source selections');
  const file=frameSettingsPath(path);
  writeFileSync(file,JSON.stringify({model:'test/owner/model',toolSources:['shared/tool.mk','frame/Makefile','shared/tool.mk']}));
  writeFileSync(join(directory,'shared','tool.mk'),'');
  writeFileSync(join(path,'Makefile'),'');
  const settings=readFrameSettings(path)!;
  assert.deepEqual(settings,{model,toolSources:['shared/tool.mk','frame/Makefile']});
  assert.deepEqual(resolveToolSources(path,settings.toolSources),[join(directory,'shared','tool.mk'),join(path,'Makefile')]);
  const updated={...settings,model:{provider:'other',modelId:'another'}};
  writeFrameSettings(path,updated);
  assert.deepEqual(readFrameSettings(path),updated);
  assert.doesNotMatch(readFileSync(file,'utf8'),/thinkingLevel/);
  for(const invalid of ['frame/absent.mk','shared','frame/','/etc/Makefile','other/Makefile','frame/../shared/tool.mk']) {
    assert.throws(()=>resolveToolSources(path,[invalid]),/toolSources/);
  }
});

test('frame settings round-trip and resolve relative tool layers',()=>{
  const path=frame('layer-selections');
  const file=frameSettingsPath(path);
  const storyboard=join(workspace,'eeadwig','storyboard');
  const bare=join(workspace,'eeadwig','bare');
  mkdirSync(storyboard,{recursive:true});
  mkdirSync(bare,{recursive:true});
  writeFileSync(join(storyboard,'Makefile'),'storyboard-render:\n\t@true\n');
  writeFileSync(join(storyboard,'storyboard.md'),'Storyboard guidance\n');
  writeFileSync(join(bare,'Makefile'),'bare-run:\n\t@true\n');
  writeFileSync(file,JSON.stringify({
    model:'test/owner/model',
    layers:['../eeadwig/storyboard','../eeadwig/bare','../eeadwig/storyboard']
  }));
  const settings=readFrameSettings(path)!;
  assert.deepEqual(settings,{model,layers:['../eeadwig/storyboard','../eeadwig/bare']});
  assert.deepEqual(resolveLayers([...settings.layers!,'shared/../../eeadwig/storyboard']),[
    {name:'storyboard',directory:storyboard,makefilePath:join(storyboard,'Makefile'),guidancePath:join(storyboard,'storyboard.md')},
    {name:'bare',directory:bare,makefilePath:join(bare,'Makefile')}
  ]);
  const updated={...settings,model:{provider:'other',modelId:'another'}};
  writeFrameSettings(path,updated);
  assert.deepEqual(readFrameSettings(path),updated);
  const duplicate=join(workspace,'other','storyboard');
  mkdirSync(duplicate,{recursive:true});
  writeFileSync(join(duplicate,'Makefile'),'');
  assert.throws(()=>resolveLayers(['../eeadwig/storyboard','../other/storyboard']),/Duplicate layer name: storyboard/);
  const brokenGuidance=join(workspace,'eeadwig','broken');
  mkdirSync(join(brokenGuidance,'broken.md'),{recursive:true});
  writeFileSync(join(brokenGuidance,'Makefile'),'');
  assert.throws(()=>resolveLayers(['../eeadwig/broken']),/Layer guidance is not a file/);
  const missingMakefile=join(workspace,'eeadwig','nomake');
  mkdirSync(missingMakefile,{recursive:true});
  assert.throws(()=>resolveLayers(['../eeadwig/nomake']),/Layer Makefile is missing/);
  writeFileSync(join(directory,'shared','Makefile'),'');
  for(const invalid of [
    '',
    '/wip/eeadwig/storyboard',
    '../eeadwig/storyboard/',
    './storyboard',
    'shared/..',
    'shared',
    'frame',
    '../eeadwig/BadName',
    '../eeadwig/missing'
  ]) {
    assert.throws(()=>resolveLayers([invalid]),/layers|Layer|layer/);
  }
});

test('invalid updates preserve the previous settings file',()=>{
  const path=frame('invalid-update');
  const file=frameSettingsPath(path);
  writeFrameSettings(path,{model});
  const previous=readFileSync(file,'utf8');
  for(const settings of [{model:{provider:'bad provider',modelId:'model'}},{model,thinkingLevel:'invented'},{model:{provider:'test',modelId:'bad model'}}]) {
    assert.throws(()=>writeFrameSettings(path,settings as Parameters<typeof writeFrameSettings>[1]));
    assert.equal(readFileSync(file,'utf8'),previous);
    assert.deepEqual(readdirSync(dirname(file)),['settings.json']);
  }
});

test('present malformed frame settings fail instead of becoming a missing file',()=>{
  const path=frame('invalid-read');
  const file=frameSettingsPath(path);
  for(const source of [
    '',
    '[]',
    '{}',
    JSON.stringify({model:'secret-invalid-marker'}),
    JSON.stringify({model:'test/model',thinkingLevel:'unknown'}),
    JSON.stringify({model:'test/model',memory:true}),
    JSON.stringify({model:'test/model',layers:'../eeadwig/storyboard'}),
    JSON.stringify({model:'test/model',layers:['']}),
    JSON.stringify({model:'test/model',toolSources:'shared/Makefile'}),
    JSON.stringify({model:'test/model',unrecognized:'secret-marker'}),
    '{invalid',
  ]) {
    writeFileSync(file,source);
    assert.throws(()=>readFrameSettings(path),error=>error instanceof Error && !error.message.includes('secret-marker') && !error.message.includes('secret-invalid-marker'));
  }
});

test('saved frame settings ignore ambient overrides and tool environment files',()=>{
  const path=frame('isolated');
  const toolSource='PRIVATE_TOKEN=secret-marker\n';
  writeFileSync(join(path,'.env'),toolSource);
  writeFrameSettings(path,{model});
  assert.deepEqual(readFrameSettings(path),{model});
  assert.equal(readFileSync(join(path,'.env'),'utf8'),toolSource);
});

test.after(()=>rmSync(workspace,{recursive:true,force:true}));
