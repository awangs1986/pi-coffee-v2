import {channel} from 'node:diagnostics_channel';
import {mkdir, realpath} from 'node:fs/promises';
import {join, relative} from 'node:path';
import type {AgentSession, AgentSessionFactory, AgentHistoryRead} from './agent-adapter.js';
import type {HistoryEntry} from '../shared/protocol.js';
import {withPriorHistory} from './takeover.js';
import {unknownHistory} from './native/history-source.js';
import type {MishuRoster} from './mishu-roster.js';
import type {Secretary} from './mishu-roster-store.js';

// Ordinary Coffee display synchronization continues for unselected Chats.
// Distinguish these passive native reads from secretary inquiries in audits.
const displayReads = channel('pi-coffee.mishu.display-history.lookup');

export interface SecretaryRole {
  roleId:string; root:string; engine:'pi'|'codex'; nativeId?:string;
  initialModel?:Secretary['initialModel'];
}

export async function openMishuRole(factory:AgentSessionFactory, role:SecretaryRole, previous:HistoryEntry[],
  runtime:{extensions:string[];env:Record<string,string>}, roster:MishuRoster) {
  for (const dir of [role.root, join(role.root,'chat'), join(role.root,'sessions')]) {
    await mkdir(dir, {recursive:true, mode:0o700});
    if (relative(await realpath(dir),dir)) throw Error('Invalid role directory');
  }
  let chat:AgentSession;
  let initialModel = role.initialModel;
  if (role.engine === 'codex') {
    if (!factory.restrictedChat) throw Error('Restricted native Chat unavailable');
    const opened = await factory.restrictedChat(role.root).open(role.roleId,
      {model:initialModel?.id,nativeId:role.nativeId,context:text=>roster.foreground(role.roleId,text)});
    role.nativeId = opened.nativeId;
    chat = new Proxy(opened.session, {get(target,key) {
      // No native command, context reset, Goal, or steering can bypass the
      // single foreground turn. Keep its displayed prefix in the same page.
      if (['setContextPreset','setSpeed','runCommand','getHistoryPage'].includes(String(key))) return;
      if (key === 'getCommands') return async () => [];
      if (['steer','followUp','compact'].includes(String(key)))
        return async () => {throw Error('Operation unavailable in restricted Chat');};
      const value = Reflect.get(target,key);
      return typeof value === 'function' ? value.bind(target) : value;
    }});
  } else {
    if (!factory.isolatedChat) throw Error('Isolated Chat unavailable');
    const pi = factory.isolatedChat(role.root,runtime);
    const roleId = role.roleId;
    let requireExisting = roster.hasPiTranscript(roleId);
    // Adopt a verified transcript from earlier r1 versions. A new Pi Chat
    // has no file until the first assistant message, even after setModel.
    if (!requireExisting && (await pi.read(roleId)).sourceFreshness === 'current') {
      roster.recordPiTranscript(roleId);
      requireExisting = true;
    }
    chat = await pi.open(roleId,{requireExisting});
    if (requireExisting) {
      // The native transcript owns all later model changes.
      initialModel = undefined;
    } else {
      const unsubscribe = chat.onEvent(raw => {
        const event = raw as {type?:string; message?:{role?:string}};
        if (event?.type !== 'message_end' || event.message?.role !== 'assistant') return;
        try {roster.recordPiTranscript(roleId); unsubscribe();}
        catch {console.warn('Could not record the MISHU Pi transcript binding.');}
      });
    }
  }
  if (initialModel) {
    const {provider,id} = initialModel;
    try {
      if (role.engine === 'pi') await chat.setModel(provider,id);
      const selected = await chat.getModels();
      if (selected.current?.provider !== provider || selected.current.id !== id ||
          !selected.models.some(m=>m.provider===provider && m.id===id)) throw Error('Model mismatch');
    } catch (error) {await chat.stop(); throw error;}
  }
  const getState = chat.getState.bind(chat);
  chat.getState = async () => {
    const state = await getState();
    return {...state, messageCount:previous.length + state.messageCount};
  };
  return withPriorHistory(chat, previous);
}

// A role has the original display ID but its own native session and data
// directory. Only the Host display projection sees both segments together.
export function withMishuRoles(factory: AgentSessionFactory, roster: MishuRoster,
  runtimeUrl: () => string): AgentSessionFactory {
  const prefix = async (id:string, role:SecretaryRole) => {
    const recorded = roster.priorDisplay(role.roleId);
    if (recorded) return recorded;
    const prior = await factory.readHistory?.(id);
    if (prior?.sourceFreshness !== 'current') return;
    return prior.history.entries.map(entry => ({...entry,id:'prior:' + entry.id}));
  };
  const create: AgentSessionFactory['create'] = async options => {
    const id = options.sessionId;
    const role = await roster.role(id);
    if (!role) return factory.create(options);
    const previous = await prefix(id,role);
    if (!previous) throw Error('Original conversation history is unavailable. Restore it before reopening MISHU.');
    const runtime = await roster.configuration(id, runtimeUrl(), role.roleId);
    if (!runtime) throw Error('Secretary unavailable');
    return openMishuRole(factory, role, previous, runtime, roster);
  };
  const readNative = async (id:string):Promise<AgentHistoryRead> => {
    const role = await roster.role(id);
    if (!role) {
      displayReads.publish({id});
      return factory.readHistory!(id);
    }
    const source = role.engine === 'codex'
      ? await factory.restrictedChat!(role.root).read(role.nativeId!)
      : await factory.isolatedChat!(role.root).read(role.roleId);
    if (source.sourceFreshness !== 'current') return source;
    const previous = await prefix(id, role);
    if (!previous || (await roster.role(id))?.roleId !== role.roleId) return unknownHistory(source.binding);
    return {...source, history:{...source.history, entries:[...previous,...source.history.entries]}};
  };
  const read = async (id:string):Promise<AgentHistoryRead> => {
    const source = await readNative(id);
    if (source.sourceFreshness !== 'current' || await roster.secretaryId() !== id) return source;
    return {...source,history:{...source.history,entries:roster.withReports(id,source.history.entries)}};
  };
  // Keep native factory methods bound to their original receiver. Only
  // explicit session openings and passive display reads need the role mapping.
  return new Proxy(factory,{get(target,key) {
    if (key === 'create') return create;
    if (key === 'readHistory' && target.readHistory) return read;
    const value = Reflect.get(target,key);
    return typeof value === 'function' ? value.bind(target) : value;
  }});
}
