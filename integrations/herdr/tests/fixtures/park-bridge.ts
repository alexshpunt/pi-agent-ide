import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import herdr from '../../src/index.ts';

/** Herdr bridge with one fixture sub-agent that can be parked, restored on a new terminal and forgotten. */
export default async function fixture(pi: ExtensionAPI) {
  let ownerSession = '';
  pi.on('session_start', (_event, ctx) => { ownerSession = ctx.sessionManager.getSessionId(); });
  let agent: { terminal: string; pid: number; status: string; reply: string; at: string } | undefined;
  let bookmark: { id: string } | undefined;
  const parkArgs: Record<string, unknown>[] = [], restoreArgs: Record<string, unknown>[] = [], forgotten: string[] = [], commands: string[] = [];
  const profiles = [{ id: 'research', name: 'Research', description: 'Research and searches', model: 'fixture/fast', thinking: 'low' }];
  const child = { session: 'sub', sessionFile: '/sessions/sub.jsonl', folder: '/repo', model: 'fixture/fast' };
  pi.events.on('herdr:bridge', (request: unknown) => {
    (request as { provide(api: unknown): void }).provide({ version: 1,
      async command(name: string, args: Record<string, unknown>) {
        commands.push(name);
        if (name === 'workflow.get') return { version: 1, profiles };
        if (name === 'agent.subagent') {
          agent = { terminal: 'laptop/t7', pid: 7, status: 'working', reply: 'Starting the research.', at: new Date().toISOString() };
          return { outcome: 'started', terminal: 'laptop/t7', tab: 'laptop/tb7', space: 'laptop/sp1', model: 'fixture/fast' };
        }
        if (name === 'agent.ownership') return { owner: { terminal: 'workstation/t1', session: ownerSession }, revision: 0 };
        if (name === 'agent.list') return { agents: agent ? [{ terminal: agent.terminal, name: 'research-tooltips', state: 'live', status: agent.status }] : [] };
        if (name === 'agent.inspect') {
          if (!agent || args.terminal !== agent.terminal) throw Error('No such terminal');
          return { terminal: agent.terminal, name: 'research-tooltips', state: 'live', pid: agent.pid, session: 'sub', inspection: {
            busy: agent.status === 'working', failed: false, omitted: { calls: 0, reasoning: 0 },
            events: [{ kind: 'reply', at: agent.at, text: agent.reply }] } };
        }
        if (name === 'agent.park') {
          parkArgs.push(args);
          if (!agent || args.terminal !== agent.terminal) throw Error('No such terminal');
          agent = undefined;
          bookmark = { id: 'pk-1a2b3c4d' };
          return { outcome: 'parked', bookmark: bookmark.id, name: 'research-tooltips', terminal: 'laptop/t7', session: 'sub', sessionFile: child.sessionFile, relation: 'subagent' };
        }
        if (name === 'agent.parked') {
          return { items: bookmark ? [{ id: bookmark.id, name: 'research-tooltips', state: 'parked', relation: 'subagent', parkedAt: Date.now() - 3_600_000, task: 'Find how GPUI shows tooltips.', child }] : [] };
        }
        if (name === 'agent.restore') {
          restoreArgs.push(args);
          if (!bookmark || args.id !== bookmark.id) throw Error('Unknown bookmark');
          bookmark = undefined;
          agent = { terminal: 'laptop/t8', pid: 8, status: 'working', reply: 'Back at work.', at: new Date().toISOString() };
          return { outcome: 'restored', terminal: 'laptop/t8', space: 'laptop/sp2', tab: 'laptop/tb8', name: 'research-tooltips', bookmark: String(args.id), session: 'sub', sessionFile: child.sessionFile, relation: 'subagent', confirmed: true };
        }
        if (name === 'agent.parked.forget') {
          if (!bookmark || args.id !== bookmark.id) throw Error('Unknown bookmark');
          forgotten.push(String(args.id));
          bookmark = undefined;
          return { outcome: 'forgotten', id: String(args.id), name: 'research-tooltips' };
        }
        if (name === 'agent.remove') { agent = undefined; return { outcome: 'removed' }; }
        throw Error(`Fixture command ${name} is outside the park fixture`);
      },
    });
  });
  pi.registerTool({ name: 'herdr_park_fixture', label: 'Herdr park fixture', description: 'Change the fixture sub-agent or report the fixture state',
    parameters: Type.Object({ status: Type.Optional(Type.String()), reply: Type.Optional(Type.String()) }),
    async execute(_id, args) {
      if (agent && args.status) agent.status = args.status;
      if (agent && args.reply) Object.assign(agent, { reply: args.reply, at: new Date().toISOString() });
      const state = { agent: agent ?? null, bookmark: bookmark ?? null, parkArgs, restoreArgs, forgotten, commands: [...new Set(commands)] };
      return { content: [{ type: 'text', text: JSON.stringify(state) }], details: state };
    },
  });
  await herdr(pi);
}
