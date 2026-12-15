import { accessSync, closeSync, constants, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { MODEL_THINKING_LEVELS, type ModelThinkingLevel } from '@earendil-works/pi-ai/providers/model-schema';
import { root } from './config.js';
import { modelReference, type ModelReference } from './providers.js';

export type ThinkingLevel = ModelThinkingLevel;
export type FrameSettings = {model:ModelReference;thinkingLevel?:ThinkingLevel;layers?:string[];toolSources?:string[]};
export type ResolvedLayer = {name:string;directory:string;makefilePath:string;guidancePath?:string};
const allowedKeys=new Set(['model','thinkingLevel','layers','toolSources']);
const thinkingLevels=new Set<string>(MODEL_THINKING_LEVELS);
const layerName=/^[a-z][a-z0-9_-]*$/;
export const frameSettingsPath=(directory:string)=>join(directory,'.state','settings.json');
export class FrameSettingsWriteError extends Error {
  readonly published=true;
  constructor(cause:unknown) {
    super('Frame settings were saved but synchronization failed',{cause});
    this.name='FrameSettingsWriteError';
  }
}
export function resolveLayers(sources:readonly string[]=[]):ResolvedLayer[] {
  const byName=new Map<string,ResolvedLayer>();
  for(const source of sources) {
    if(!source || isAbsolute(source) || source.includes('\\') || source.split('/').some(part=>!part || part==='.')) throw Error(`Invalid layers reference: ${source}`);
    const directory=resolve(root,source);
    if(directory===root) throw Error(`Invalid layers reference: ${source}`);
    const name=basename(directory);
    if(!layerName.test(name) || name==='shared' || name==='frame') throw Error(`Invalid layer name: ${name}`);
    const existing=byName.get(name);
    if(existing) {
      if(existing.directory!==directory) throw Error(`Duplicate layer name: ${name}`);
      continue;
    }
    if(!statSync(directory,{throwIfNoEntry:false})?.isDirectory()) throw Error(`Layer directory is missing or is not a directory: ${directory}`);
    const makefilePath=join(directory,'Makefile');
    if(!statSync(makefilePath,{throwIfNoEntry:false})?.isFile()) throw Error(`Layer Makefile is missing or is not a file: ${makefilePath}`);
    accessSync(makefilePath,constants.R_OK);
    const candidateGuidance=join(directory,`${name}.md`);
    const guidanceStat=statSync(candidateGuidance,{throwIfNoEntry:false});
    let guidancePath:string|undefined;
    if(guidanceStat) {
      if(!guidanceStat.isFile()) throw Error(`Layer guidance is not a file: ${candidateGuidance}`);
      accessSync(candidateGuidance,constants.R_OK);
      guidancePath=candidateGuidance;
    }
    byName.set(name,{name,directory,makefilePath,...(guidancePath?{guidancePath}:{})});
  }
  return [...byName.values()];
}
export function resolveToolSources(directory:string,sources:readonly string[]=[]):string[] {
  return sources.map(source=>{
    const [namespace,...parts]=source.split('/');
    if((namespace!=='shared' && namespace!=='frame') || !parts.length || parts.some(part=>!part || part==='..' || part==='.')) throw Error(`Invalid toolSources reference: ${source}`);
    const path=join(namespace==='shared'?join(root,'shared'):directory,...parts);
    if(!statSync(path,{throwIfNoEntry:false})?.isFile()) throw Error(`toolSources file is missing or is not a file: ${path}`);
    accessSync(path,constants.R_OK);
    return path;
  });
}

function parseSettings(source:string):FrameSettings {
  let parsed:unknown;
  try {parsed=JSON.parse(source);} catch {throw Error('Invalid frame settings JSON');}
  if(!parsed || typeof parsed!=='object' || Array.isArray(parsed)) throw Error('Invalid frame settings: expected a JSON object');
  const record=parsed as Record<string,unknown>;
  for(const key of Object.keys(record)) {
    if(!allowedKeys.has(key)) throw Error(`Invalid frame settings: unknown key ${key}`);
  }
  if(typeof record.model!=='string' || !/^[^/\s]+\/\S+$/.test(record.model)) throw Error('Invalid frame settings: model must be provider/model-id');
  const model=modelReference(record.model);
  const settings:FrameSettings={model};
  if(record.thinkingLevel!==undefined) {
    if(typeof record.thinkingLevel!=='string' || !thinkingLevels.has(record.thinkingLevel)) throw Error('Invalid frame settings: thinkingLevel');
    settings.thinkingLevel=record.thinkingLevel as ThinkingLevel;
  }
  if(record.layers!==undefined) {
    if(!Array.isArray(record.layers) || record.layers.some(item=>typeof item!=='string' || !item.trim())) throw Error('Invalid frame settings: layers');
    const layers=[...new Set(record.layers.map(item=>item.trim()))];
    if(layers.length) settings.layers=layers;
  }
  if(record.toolSources!==undefined) {
    if(!Array.isArray(record.toolSources) || record.toolSources.some(item=>typeof item!=='string' || !item.trim())) throw Error('Invalid frame settings: toolSources');
    const sources=[...new Set(record.toolSources.map(item=>item.trim()))];
    if(sources.length) settings.toolSources=sources;
  }
  return settings;
}

export function readFrameSettings(directory:string):FrameSettings|undefined {
  let source:string;
  try {source=readFileSync(frameSettingsPath(directory),'utf8');}
  catch(error) {if((error as NodeJS.ErrnoException).code==='ENOENT') return undefined;throw error;}
  return parseSettings(source);
}

export function writeFrameSettings(directory:string,settings:FrameSettings):void {
  const payload:Record<string,unknown>={model:`${settings.model.provider}/${settings.model.modelId}`};
  if(settings.thinkingLevel!==undefined) payload.thinkingLevel=settings.thinkingLevel;
  if(settings.layers?.length) payload.layers=[...new Set(settings.layers)];
  if(settings.toolSources?.length) payload.toolSources=[...new Set(settings.toolSources)];
  const source=JSON.stringify(payload,null,2)+'\n';
  const validated=parseSettings(source);
  if(validated.model.provider!==settings.model.provider || validated.model.modelId!==settings.model.modelId || validated.thinkingLevel!==settings.thinkingLevel
    || JSON.stringify(validated.layers ?? [])!==JSON.stringify(settings.layers ?? [])
    || JSON.stringify(validated.toolSources ?? [])!==JSON.stringify(settings.toolSources ?? [])) throw Error('Frame settings cannot be represented in settings.json');
  const destination=frameSettingsPath(directory);
  const stateDir=dirname(destination);
  mkdirSync(stateDir,{recursive:true,mode:0o700});
  const temporary=join(stateDir,`.settings-${randomUUID()}.tmp`);
  let published=false;
  try {
    try {
      const file=openSync(temporary,'wx',0o600);
      try {writeFileSync(file,source);fsyncSync(file);} finally {closeSync(file);}
      renameSync(temporary,destination);
      published=true;
      const parent=openSync(stateDir,'r');
      try {fsyncSync(parent);} finally {closeSync(parent);}
    } finally {rmSync(temporary,{force:true});}
  } catch(error) {
    if(published) throw new FrameSettingsWriteError(error);
    throw error;
  }
}
