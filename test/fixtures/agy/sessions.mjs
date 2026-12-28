import {createHash, randomUUID} from 'node:crypto';
import {mkdir, readdir, readFile, rename, writeFile} from 'node:fs/promises';
import {dirname, join, relative} from 'node:path';

const digest = value => createHash('sha256').update(value).digest('hex');
export const bindingTag = id => digest(id).slice(0, 16);
const validId = id => typeof id === 'string' && /^agy-sim-[0-9a-f-]{36}$/.test(id);

// Native state is outside checkouts. The Host-selected home and launch cwd
// determine the scope, never a path in an ACP request or a browser task ID.
export function scopedSessions(home) {
  const cwd = process.cwd();
  const scope = relative(dirname(home), cwd);
  const task = /^(chats|projects\/checkouts)\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(scope);
  if (!task && scope !== 'projects') throw Error('Unknown workspace');
  const workspace = digest(cwd);
  const directory = join(home, workspace);

  async function load(sessionId) {
    if (!task || !validId(sessionId)) throw Error('Invalid binding');
    const row = JSON.parse(await readFile(join(directory, sessionId + '.json'), 'utf8'));
    if (row.sessionId !== sessionId || row.workspace !== workspace || !/^[a-f0-9-]{36}$/.test(row.route)
        || !Array.isArray(row.turns) || row.turns.some(turn =>
          typeof turn.input !== 'string' || typeof turn.text !== 'string' || typeof turn.answer !== 'string'
          || !Array.isArray(turn.updates) || turn.updates.some(u => u.sessionUpdate === 'agent_message_chunk'
            ? u.content?.type !== 'text' || typeof u.content.text !== 'string'
            : !['tool_call', 'tool_call_update'].includes(u.sessionUpdate) || typeof u.toolCallId !== 'string')
          || turn.updates.filter(u => u.sessionUpdate === 'agent_message_chunk').map(u => u.content.text).join('') !== turn.answer)) {
      throw Error('Invalid binding');
    }
    return row;
  }
  return {
    async create() {
      if (!task) throw Error('No task');
      const sessionId = 'agy-sim-' + randomUUID();
      await mkdir(directory, {recursive:true, mode:0o700});
      await writeFile(join(directory, sessionId + '.json'), JSON.stringify({workspace, sessionId, route:randomUUID(), turns:[]}),
        {flag:'wx', mode:0o600});
      return sessionId;
    },
    load,
    async append(row, turn) {
      const previous = await load(row.sessionId);
      if (JSON.stringify(previous) !== JSON.stringify(row)) throw Error('Session changed');
      const path = join(directory, row.sessionId + '.json');
      const temporary = path + '.' + randomUUID() + '.tmp';
      await writeFile(temporary, JSON.stringify({...row, turns:[...row.turns, turn]}), {flag:'wx', mode:0o600});
      await rename(temporary, path);
    },
    async list() {
      const files = await readdir(directory).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      const sessions = [];
      for (const file of files.sort()) {
        if (!file.endsWith('.json')) throw Error('Unexpected session record');
        const {sessionId} = await load(file.slice(0, -5));
        sessions.push({sessionId, cwd});
      }
      return sessions;
    },
  };
}
