import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import herdr from '../../src/index.ts';

/**
 * This Pi is a helper (workstation/t2, named exec-x) owned by workstation/t1. The Herdr bridge records
 * every message sent to the owner; a tool plays the mini GUI by emitting herdr:user-action.
 */
export default async function fixture(pi: ExtensionAPI) {
  process.env.HC_TERMINAL_ID = 't2';
  let session = '';
  let hasOwner = true;
  pi.on('session_start', (_event, ctx) => { session = ctx.sessionManager.getSessionId(); });
  const sent: { terminal: unknown; message: string }[] = [];
  pi.events.on('herdr:bridge', (request: unknown) => {
    (request as { provide(api: unknown): void }).provide({
      version: 1,
      origin: async () => ({ terminal: 'workstation/t2', pid: 2, session }),
      async command(name: string, args: Record<string, unknown>) {
        if (name === 'agent.ownership')
          return { owner: hasOwner ? { terminal: 'workstation/t1', session: 'owner-session' } : null, revision: 0 };
        if (name === 'agent.list') return { agents: [{ terminal: 'workstation/t2', name: 'exec-x', state: 'live', status: 'working' }] };
        if (name === 'agent.inspect')
          return { terminal: args.terminal, state: 'live', pid: 1, session: 'owner-session', inspection: { busy: false, events: [] } };
        if (name === 'agent.send') {
          sent.push({ terminal: args.terminal, message: String(args.message) });
          return { outcome: 'submitted' };
        }
        throw Error(`Fixture command ${name} is outside the user-action fixture`);
      },
    });
  });
  pi.registerTool({
    name: 'herdr_user_action_fixture',
    label: 'Herdr user action fixture',
    description: 'Emit herdr:user-action as the mini GUI does, wait for the owner notices, and report them',
    parameters: Type.Object({
      actions: Type.Array(Type.Record(Type.String(), Type.Unknown())),
      owner: Type.Optional(Type.Boolean()),
      expect: Type.Integer(),
    }),
    async execute(_id, args) {
      hasOwner = args.owner ?? true;
      sent.length = 0;
      for (const action of args.actions) pi.events.emit('herdr:user-action', { version: 1, ...action });
      // A notice goes out after the App confirms the owner; give the absent ones a moment too.
      const deadline = Date.now() + (args.expect > 0 ? 8000 : 1500);
      while (sent.length < args.expect && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      const state = { sent: [...sent] };
      return { content: [{ type: 'text', text: JSON.stringify(state) }], details: state };
    },
  });
  await herdr(pi);
}
