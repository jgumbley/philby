import { collapseSystemMessages, normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import { GenerationTask, hook } from '@earendil-works/pi-durable';
import { markTurnResponse } from '../tmux/index.js';

export const frameContext=hook(GenerationTask,{
  onYield:answer=>{
    if(answer.stopReason==='stop') markTurnResponse();
    return undefined;
  },
  beforeRequest:({messages})=>collapseSystemMessages(normalizeContext({messages:[...messages]}))
});
