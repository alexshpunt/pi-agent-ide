import {
  EDIT_EXECUTION_TIMEOUT_MS,
  EDIT_WAIT_TIMEOUT_MS,
  isResourceResolutionAttempt,
  type ResourceAccess,
  type ResourceResolutionAttempt,
  type ResourceResolverContext,
  resourceAccesses,
  resourceScheduler,
} from "pi-agent-resource";

import type { TextEditCompletionListener } from "#src/api/edit-completion.ts";
import type { TextMutationGuardRegistration } from "#src/api/mutation-guard.ts";
import {
  type AddressWriter,
  isResourceResolverRegistration,
  isTextEditorPlugin,
  type TextEditorPlugin,
  type TextEditorPluginApi,
} from "#src/api/plugin-protocol.ts";
import {
  isTextPostEditHandlerRegistration,
  type TextPostEditHandlerRegistration,
} from "#src/api/post-edit.ts";
import {
  editTextResources,
  type RegisteredResolver,
  type TextResourcesEditContext,
  type TextResourcesEditOutcome,
  type TextResourcesOperation,
} from "#src/core/text-resources.ts";

export interface TextEditorCore {
  /** The source that saves an address, such as `task://new`. Undefined for a file. */
  addressWriterOf(address: string): AddressWriter | undefined;
  /** Reads the sources and writes the new texts that the operation returns, all or none. */
  editTexts(
    sources: readonly string[],
    context: TextResourcesEditContext,
    operation: TextResourcesOperation,
  ): Promise<TextResourcesEditOutcome>;
  /** Runs work that writes these files after all earlier work on them. */
  whenFilesAreFree<T>(sources: readonly string[], cwd: string, work: () => Promise<T>): Promise<T>;
  onDidEdit(listener: TextEditCompletionListener): () => void;
  registerPostEditHandler(registration: TextPostEditHandlerRegistration): () => void;
  /** What the handlers do with a changed file, as lines for the model. */
  explainEdits(): readonly string[];
  /** What a plugin adds takes effect only when its complete setup succeeded. */
  registerPlugin(plugin: TextEditorPlugin): Promise<void>;
  waitForPendingPlugins(): Promise<void>;
}

// Remote owner discovery can include a cold SSH connection, not just a local lock wait.
function resolutionWaitTimeout(sources: readonly string[], cwd: string): number {
  const sshSource = sources.some(
    (source) =>
      source.startsWith("ssh://") ||
      (cwd.startsWith("ssh://") &&
        source.length > 0 &&
        (!/^[a-z][a-z\d+.-]*:/iu.test(source) || /^[a-z]:[/\\]/iu.test(source))),
  );
  return sshSource ? EDIT_EXECUTION_TIMEOUT_MS : EDIT_WAIT_TIMEOUT_MS;
}

/** Resolve owners once before scheduling, without reading or modifying their contents. */
function scopedResolvers(
  sources: readonly string[],
  context: ResourceResolverContext,
  resolvers: readonly RegisteredResolver[],
): {
  resolvers: readonly RegisteredResolver[];
  accesses: Promise<readonly ResourceAccess[] | undefined>;
} {
  const cached = resolvers.map((registered) => {
    const attempts = new Map<string, Promise<ResourceResolutionAttempt>>();
    return {
      ...registered,
      resolver: {
        ...registered.resolver,
        tryResolve(source: string, request: ResourceResolverContext) {
          let pending = attempts.get(source);
          if (pending === undefined) {
            pending = registered.resolver.tryResolve(source, request);
            attempts.set(source, pending);
          }
          return pending;
        },
      },
    };
  });
  const accesses = Promise.all(
    sources.map(async (source) => {
      try {
        for (const { resolver } of cached) {
          const attempt = await resolver.tryResolve(source, { ...context, deferSnapshot: true });
          if (!isResourceResolutionAttempt(attempt)) return undefined;
          if (attempt.kind === "not-handled") continue;
          if (attempt.kind === "failed") return undefined;
          return await resourceAccesses(attempt.resource.source, context.cwd, "write");
        }
      } catch {
        // Let the normal edit pipeline report the cached resolution failure.
      }
      return undefined;
    }),
  ).then((sets) =>
    sets.some((set) => set === undefined) ? undefined : sets.flatMap((set) => set ?? []),
  );
  return { resolvers: cached, accesses };
}

export function createTextEditorCore(): TextEditorCore {
  const resolvers: RegisteredResolver[] = [];
  const addressWriters: AddressWriter[] = [];
  const postEditHandlers = new Map<string, TextPostEditHandlerRegistration>();
  const editCompletionListeners = new Set<TextEditCompletionListener>();
  const mutationGuards: TextMutationGuardRegistration[] = [];
  const plugins = new Map<string, { readonly plugin: TextEditorPlugin; ready: Promise<void> }>();
  let registrationQueue = Promise.resolve();

  const setUp = async (plugin: TextEditorPlugin): Promise<void> => {
    let pending: Array<() => void> | undefined = [];
    const add = (contribution: () => void): void => {
      if (pending === undefined) contribution();
      else pending.push(contribution);
    };
    const api: TextEditorPluginApi = {
      addResolver(registration) {
        if (!isResourceResolverRegistration(registration))
          throw new TypeError(`Plugin ${plugin.id} provided an invalid resource resolver`);
        const { resolver, priority = 0 } = registration;
        add(() => {
          if (resolvers.some((known) => known.resolver.id === resolver.id))
            throw new Error(`Resource resolver ${resolver.id} is already registered`);
          resolvers.push({ resolver, priority, order: resolvers.length });
          resolvers.sort(
            (left, right) => left.priority - right.priority || left.order - right.order,
          );
        });
      },
      addAddressWriter(writer) {
        add(() => addressWriters.push(writer));
      },
      addMutationGuard(registration) {
        add(() => mutationGuards.push(registration));
      },
      onDidEdit(listener) {
        add(() => editCompletionListeners.add(listener));
        return () => {
          editCompletionListeners.delete(listener);
        };
      },
    };
    await plugin.setup(api);
    const contributions = pending;
    pending = undefined;
    for (const contribute of contributions) contribute();
  };

  return {
    addressWriterOf: (address) =>
      addressWriters.find((writer) => address.startsWith(writer.scheme)),
    editTexts(sources, context, operation) {
      if (sources.length === 0) throw new TypeError("No source was provided.");
      const scoped = scopedResolvers(sources, context, resolvers);
      return resourceScheduler.run(
        scoped.accesses,
        () =>
          editTextResources(
            sources,
            context,
            scoped.resolvers,
            [...postEditHandlers.values()],
            [...editCompletionListeners],
            [...mutationGuards],
            operation,
          ),
        context.signal,
        {
          waitTimeoutMs: resolutionWaitTimeout(sources, context.cwd),
          waitTimeoutForAccesses: (resolved) =>
            resolved.length > 0 ? EDIT_EXECUTION_TIMEOUT_MS : undefined,
        },
      );
    },
    whenFilesAreFree(sources, cwd, work) {
      const accesses = Promise.all(
        sources.map((source) => resourceAccesses(source, cwd, "write")),
      ).then((sets) => sets.flat());
      return resourceScheduler.run(accesses, work, undefined, {
        waitTimeoutMs: resolutionWaitTimeout(sources, cwd),
        waitTimeoutForAccesses: () => EDIT_EXECUTION_TIMEOUT_MS,
        waitFor: sources.join(", "),
      });
    },
    onDidEdit(listener) {
      editCompletionListeners.add(listener);
      return () => editCompletionListeners.delete(listener);
    },
    explainEdits() {
      const sentences = [...postEditHandlers.values()].flatMap(({ explain }) => explain?.() ?? []);
      return sentences.map((sentence) => `// ${sentence}`);
    },
    registerPostEditHandler(registration): () => void {
      if (!isTextPostEditHandlerRegistration(registration)) {
        throw new TypeError("Invalid text editor post-edit handler registration");
      }

      if (postEditHandlers.has(registration.id)) {
        throw new Error(`Post-edit handler ${registration.id} is already registered`);
      }

      postEditHandlers.set(registration.id, registration);
      return () => {
        if (postEditHandlers.get(registration.id) === registration) {
          postEditHandlers.delete(registration.id);
        }
      };
    },
    async registerPlugin(plugin) {
      if (!isTextEditorPlugin(plugin)) throw new TypeError("Invalid text editor plugin");
      const known = plugins.get(plugin.id);
      if (known?.plugin === plugin) return known.ready;
      if (known !== undefined) throw new Error(`Plugin ${plugin.id} is already registered`);
      const ready = registrationQueue.then(() => setUp(plugin));
      plugins.set(plugin.id, { plugin, ready });
      registrationQueue = ready.catch(() => {
        plugins.delete(plugin.id);
      });
      return ready;
    },
    async waitForPendingPlugins() {
      await registrationQueue;
    },
  };
}
