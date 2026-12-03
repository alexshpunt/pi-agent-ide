import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import herdr from '../../src/index.ts';

type Step = { afterMs: number; status: string; reply?: string; pending?: 'shell' | 'none' };

/** Herdr bridge with one fixture replica whose stops follow a timed script while the original runs or idles. */
export default async function fixture(pi: ExtensionAPI) {
  let ownerSession = '';
  pi.on('session_start', (_event, ctx) => { ownerSession = ctx.sessionManager.getSessionId(); });
  let replica: { status: string; reply: string; at: string; pending: unknown[] } | undefined;
  const shell = { kind: 'shell', summary: 'shell:ci-watch', state: 'running', wakes: true, wakeOn: 'completion', startedAt: Date.now() };
  pi.events.on('herdr:bridge', (request: unknown) => {
    (request as { provide(api: unknown): void }).provide({ version: 1,
      async command(name: string, args: Record<string, unknown>) {
        if (name === 'agent.replicate') {
          // The copy inherits the original's last reply until it works on its assignment.
          replica = { status: 'done', reply: 'inherited-reply', at: '2026-11-19T00:00:00Z', pending: [] };
          return { terminal: 'laptop/t9', tab: 'laptop/tb9', space: 'laptop/sp1' };
        }
        if (name === 'agent.ownership') return { owner: { terminal: 'workstation/t1', session: ownerSession }, revision: 0 };
        if (name === 'agent.helper-locate') return null;
        if (name === 'agent.list') return { agents: replica ? [{ terminal: 'laptop/t9', name: 'ci-helper', state: 'live', status: replica.status }] : [] };
        if (name === 'agent.inspect') {
          if (!replica || args.terminal !== 'laptop/t9') throw Error('No such terminal');
          return { terminal: 'laptop/t9', name: 'ci-helper', state: 'live', pid: 9, session: 'replica', inspection: {
            busy: replica.status === 'working', failed: false, pending: replica.pending, omitted: { calls: 0, reasoning: 0 },
            events: [{ kind: 'reply', at: replica.at, text: replica.reply }] } };
        }
        throw Error(`Fixture command ${name} is outside the quiet-stop fixture`);
      },
    });
  });
  pi.registerTool({ name: 'herdr_quiet_fixture', label: 'Herdr quiet-stop fixture', description: 'Script the fixture replica and optionally keep this call running',
    parameters: Type.Object({
      steps: Type.Array(Type.Object({ afterMs: Type.Number(), status: Type.String(), reply: Type.Optional(Type.String()), pending: Type.Optional(Type.String()) })),
      holdMs: Type.Optional(Type.Number()),
    }),
    async execute(_id, args) {
      for (const step of args.steps as Step[])
        setTimeout(() => {
          if (!replica) return;
          replica.status = step.status;
          replica.pending = step.pending === 'shell' ? [shell] : [];
          if (step.reply) Object.assign(replica, { reply: step.reply, at: new Date().toISOString() });
        }, step.afterMs);
      if (args.holdMs) await new Promise(resolve => setTimeout(resolve, args.holdMs));
      return { content: [{ type: 'text', text: 'scripted' }], details: {} };
    },
  });
  await herdr(pi);
}
