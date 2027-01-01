import {
  isReadPlugin,
  isResourceResolverRegistration,
  type ReadCompletionListener,
  type ReadGuardRegistration,
  type ReadPlugin,
  type ResourceResolverRegistration,
} from "#src/api/read-plugin.ts";

/** What the plugins added to `read`. */
export interface ReadPlugins {
  /** In the order in which they try to resolve a source. */
  readonly resolvers: readonly ResourceResolverRegistration[];
  readonly guards: readonly ReadGuardRegistration[];
  readonly listeners: readonly ReadCompletionListener[];
  register(plugin: ReadPlugin): Promise<void>;
  waitForPending(): Promise<void>;
}

export function createReadPlugins(): ReadPlugins {
  const resolvers: ResourceResolverRegistration[] = [];
  const guards: ReadGuardRegistration[] = [];
  const listeners: ReadCompletionListener[] = [];
  const plugins = new Map<string, { plugin: ReadPlugin; ready: Promise<void> }>();
  let queue: Promise<void> = Promise.resolve();

  const setUp = async (plugin: ReadPlugin): Promise<void> => {
    const added: {
      resolvers: ResourceResolverRegistration[];
      guards: ReadGuardRegistration[];
      listeners: ReadCompletionListener[];
    } = { resolvers: [], guards: [], listeners: [] };
    await plugin.setup({
      addResolver(registration) {
        if (!isResourceResolverRegistration(registration))
          throw new TypeError(`Plugin ${plugin.id} provided an invalid Resource resolver`);
        const { id } = registration.resolver;
        if ([...resolvers, ...added.resolvers].some(({ resolver }) => resolver.id === id))
          throw new Error(`Resource resolver ${id} is already registered`);
        added.resolvers.push(registration);
      },
      addResourceGuard(registration) {
        if (registration.id.trim() === "" || typeof registration.guard !== "function")
          throw new TypeError(`Plugin ${plugin.id} provided an invalid Resource guard`);
        if ([...guards, ...added.guards].some(({ id }) => id === registration.id))
          throw new Error(`Resource guard ${registration.id} is already registered`);
        added.guards.push(registration);
      },
      onDidRead(listener) {
        if (typeof listener !== "function")
          throw new TypeError(`Plugin ${plugin.id} provided an invalid read listener`);
        added.listeners.push(listener);
      },
    });
    resolvers.push(...added.resolvers);
    // The sort is stable: with the same priority, the earlier resolver stays first.
    resolvers.sort((left, right) => (left.priority ?? 0) - (right.priority ?? 0));
    guards.push(...added.guards);
    listeners.push(...added.listeners);
  };

  return {
    resolvers,
    guards,
    listeners,
    async register(plugin) {
      if (!isReadPlugin(plugin)) throw new TypeError("Invalid read plugin");
      const known = plugins.get(plugin.id);
      if (known?.plugin === plugin) return known.ready;
      if (known !== undefined) throw new Error(`Plugin ${plugin.id} is already registered`);
      const ready = queue.then(() => setUp(plugin));
      plugins.set(plugin.id, { plugin, ready });
      queue = ready.catch(() => {
        plugins.delete(plugin.id);
      });
      return ready;
    },
    async waitForPending() {
      await queue;
    },
  };
}
