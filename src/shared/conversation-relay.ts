export const RELAY_REQUEST_PREFIX = 'conversation-relay-';
export function automatedConversationRequest(id:string):boolean {
  return id.startsWith(RELAY_REQUEST_PREFIX) || id.startsWith('mishu-') || id.startsWith('notification-');
}
export const PEER_PATH = '/api/agent/peer-conversation';
export const PEER_TOOL = 'peer_conversation';
export const PEER_DESCRIPTION = 'Collaborate with the paired PI Coffee account. List or search conversations by title, read recent user/assistant dialogue by conversation ID, send a message, start an idle conversation, stop its current turn, or check a delivery. Use one named target at a time. Reuse the same requestId when retrying a send or start.';

const id = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const requestId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/;
export type PeerInput = {action:'list'; query?:string} |
  {action:'context'; target:string; cursor?:string} | {action:'stop'; target:string} | {action:'delivery'; target:string; requestId:string} |
  {action:'send'|'start'; target:string; requestId:string; text:string};

export function parsePeerInput(data:unknown):PeerInput|undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return;
  const row = data as Record<string,unknown>;
  const {action, target, text, query} = row;
  const only = (...keys:string[]) => Object.keys(row).every(key => keys.includes(key));
  if (action === 'list' && only('action','query')) {
    if (query === undefined) return {action};
    if (typeof query === 'string' && query.length <= 200) return {action, query};
    return;
  }
  if (typeof target !== 'string' || !id.test(target)) return;
  if (action === 'context' && only('action','target','cursor') && (row.cursor === undefined ||
      typeof row.cursor === 'string' && row.cursor.length <= 4096 && /^(live|index):[a-zA-Z0-9_.-]+$/.test(row.cursor))) {
    return {action,target,...(row.cursor ? {cursor:row.cursor} : {})};
  }
  if (action === 'stop' && only('action','target')) return {action,target};
  if (typeof row.requestId !== 'string' || !requestId.test(row.requestId)) return;
  if (action === 'delivery' && only('action','target','requestId')) return {action,target,requestId:row.requestId};
  if (action !== 'send' && action !== 'start' || !only('action','target','requestId','text')) return;
  const message = action === 'start' && text === undefined ? '继续处理当前任务。' : text;
  if (typeof message === 'string' && message.trim() && Buffer.byteLength(message) <= 16384) {
    return {action,target,requestId:row.requestId,text:message};
  }
}
