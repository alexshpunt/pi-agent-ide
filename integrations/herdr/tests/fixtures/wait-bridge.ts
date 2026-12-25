import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import herdr from '../../src/index.ts';

/** Herdr bridge with agents whose status the conversation changes, plus a delayed steering message. */
export default async function fixture(pi: ExtensionAPI) {
  const initial = { t7: 'working', t8: 'done', t9: 'done', t10: 'working' } as Record<string, string>;
  let statuses = { ...initial };
  pi.on('session_start', event => {
    statuses = { ...initial };
    const state = (globalThis as Record<symbol, unknown>)[Symbol.for('herdr.wait.reload.fixture')] as { reloads: number } | undefined;
    if ((event.reason === 'reload' && (process.env.HERDR_WAIT_RELOAD_FIXTURE === 'during' || (state?.reloads ?? 0) > 0)) || (event.reason === 'resume' && (state?.reloads ?? 0) > 1)) statuses.t7 = 'done';
  });
  pi.events.on('herdr:bridge', (request: unknown) => {
    (request as { provide(api: unknown): void }).provide({ version: 1,
      async command(name: string, args: Record<string, unknown>) {
        if (name === 'agent.list') return { agents: Object.entries(statuses).map(([terminal, status]) => ({ terminal, name: `agent-${terminal}`, state: 'live', status })) };
        if (name === 'agent.inspect') {
          const terminal = String(args.terminal), status = statuses[terminal];
          if (!status) throw Error('No such terminal');
          return { terminal, name: `agent-${terminal}`, state: 'live', pid: 1, session: 's1', inspection: {
            busy: status === 'working', failed: false, omitted: { calls: 0, reasoning: 0 },
            events: [{ kind: 'reply', at: '2026-11-17T00:00:00Z', text: `reply-of-${terminal} (${status})` }] } };
        }
        throw Error('Fixture command outside the wait fixture');
      },
    });
  });
  pi.registerTool({ name: 'herdr_wait_fixture', label: 'Herdr wait fixture', description: 'Change fixture agents or steer the session',
    executionMode: 'parallel',
    parameters: Type.Object({ terminal: Type.Optional(Type.String()), status: Type.Optional(Type.String()), steer: Type.Optional(Type.String()), pending: Type.Optional(Type.Boolean()) }),
    async execute(_id, args) {
      if (args.pending) {
        const state = (globalThis as Record<symbol, unknown>)[Symbol.for('herdr.wait.reload.fixture')] as { reloads: number } | undefined;
        if ((state?.reloads ?? 0) > 1) await new Promise(resolve => setTimeout(resolve, 5000));
        const items: unknown[] = [];
        pi.events.emit('agent:pending-work', { version: 1, add: (item: unknown) => items.push(item) });
        return { content: [{ type: 'text', text: JSON.stringify(items) }], details: { items, statuses } };
      }
      if (args.terminal && args.status) statuses[args.terminal] = args.status;
      if (process.env.HERDR_WAIT_RELOAD_FIXTURE && args.status === 'done') await new Promise(resolve => setTimeout(resolve, 5000));
      if (args.steer) {
        const message = args.steer;
        await new Promise(resolve => setTimeout(resolve, 500));
        pi.sendUserMessage(message, { deliverAs: 'steer' });
      }
      return { content: [{ type: 'text', text: JSON.stringify(statuses) }], details: { items: [] as unknown[], statuses } };
    },
  });
  if (process.env.HERDR_WAIT_RELOAD_FIXTURE) {
    const key = Symbol.for('herdr.wait.reload.fixture');
    const globals = globalThis as Record<symbol, unknown>;
    const state = (globals[key] ??= { reloads: 0, delivered: false, repeated: false, resumed: false }) as { reloads: number; delivered: boolean; repeated: boolean; resumed: boolean };
    let reload: (() => Promise<void>) | undefined;
    pi.registerCommand('wait-fixture-reload', {
      description: 'Reload after starting a background wait',
      handler: async (_args, ctx) => {
        reload = () => ctx.reload();
        pi.sendUserMessage('Start the background wait');
      },
    });
    pi.on('session_before_compact', event => ({ compaction: {
      summary: 'Fixture summary', firstKeptEntryId: event.preparation.firstKeptEntryId,
      tokensBefore: event.preparation.tokensBefore,
    } }));
    pi.registerCommand('wait-fixture-repeat', {
      description: 'Reload after the result is delivered',
      handler: async (_args, ctx) => {
        await new Promise<void>((resolve, reject) => ctx.compact({ onComplete: () => resolve(), onError: reject }));
        await ctx.reload();
      },
    });
    pi.registerCommand('wait-fixture-resume', {
      description: 'Switch away and resume the original session',
      handler: async (_args, ctx) => {
        const original = ctx.sessionManager.getSessionFile();
        if (!original) throw new Error('Missing fixture session file');
        await ctx.newSession({ withSession: async fresh => {
          await fresh.switchSession(original, { withSession: async resumed => {
            await resumed.sendUserMessage('Check the resumed session');
          } });
        } });
      },
    });
    pi.on('message_end', event => {
      if (event.message.role === 'custom' && event.message.customType === 'herdr-agents-wait') state.delivered = true;
    });
    pi.on('agent_settled', () => {
      if (reload) {
        const change = reload;
        reload = undefined;
        setTimeout(() => { void change(); }, 20);
      } else if (state.reloads === 1 && state.delivered && !state.repeated) {
        state.repeated = true;
        setTimeout(() => pi.sendUserMessage('/wait-fixture-repeat', { expandPromptTemplates: true }), 20);
      } else if (state.reloads === 2 && state.delivered && !state.resumed) {
        state.resumed = true;
        setTimeout(() => pi.sendUserMessage('/wait-fixture-resume', { expandPromptTemplates: true }), 20);
      }
    });
    pi.on('session_start', event => {
      if (event.reason !== 'reload') return;
      state.reloads++;
      pi.sendUserMessage(state.reloads === 1 ? 'Finish the fixture agent' : 'Check for duplicate results');
    });
  }
  await herdr(pi);
}
