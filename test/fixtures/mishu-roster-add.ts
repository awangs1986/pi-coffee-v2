import {join} from 'node:path';
import {SessionManager} from '@earendil-works/pi-coding-agent';
import type {Workspaces} from '../../src/host/workspaces.js';

// Echo only the current transient provider projection, never a previous
// answer, conversation history or the user's unverified candidate text.
export function rosterAnswer(request:any) {
  const content = request.messages.at(-1).content;
  const text = typeof content === 'string' ? content : content.map((c:any) => c.text).join('');
  return text.match(/【关注名单】([\s\S]+)/u)?.[1] ?? '已收到。';
}

export async function namedTask(root:string, workspaces:Workspaces, title:string|undefined, firstMessage='此处是私有历史', answer?:string) {
  const task = await workspaces.createChatConversation();
  const native = SessionManager.create(task.cwd,join(root,'sessions'),{id:task.id});
  if (title !== undefined) native.appendSessionInfo(title);
  native.appendMessage({role:'user',content:firstMessage,timestamp:Date.now()});
  native.appendMessage({role:'assistant',content:[{type:'text',text:answer ?? '确认加入 ' + task.id}],
    api:'openai-completions',provider:'fixture',model:'fixture',
    usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
    stopReason:'stop',timestamp:Date.now()});
  return task.id;
}
