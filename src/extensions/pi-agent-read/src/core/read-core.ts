import {
  READ_API_VERSION,
  READ_PROTOCOL,
  type ReadPlugin,
  type ReadPluginApi,
} from "#src/api/plugin-protocol.ts";
import {
  isFragmentResolverRegistration,
  isReadHandlerRegistration,
  isReadViewRegistration,
  isResourceResolverRegistration,
  isTextTargetResolverRegistration,
  type FragmentResolverRegistration,
  type PromptDescriptionSource,
  type ReadCompletionListener,
  type ReadParameterDescriptions,
  type ReadHandlerRegistration,
  type ReadOutputReducer,
  type ReadResourceGuardRegistration,
  type ReadViewRegistration,
  type ResourceResolverRegistration,
  type TextTargetResolverRegistration,
} from "#src/api/tools/read.ts";
import { createReadTool, type ReadTool } from "#src/core/tools/tool-read.ts";
import { readParameters, type ReadParameterText } from "#src/api/read-parameters.ts";

type PluginStatus = "active" | "pending";

interface PluginLifecycle {
  status: PluginStatus;
}

interface RegisteredPlugin {
  readonly lifecycle: PluginLifecycle;
  readonly plugin: ReadPlugin;
  readonly parameterDescriptions: ReadParameterDescriptions[];

  readonly promptGuidelines: PromptDescriptionSource[];
  readonly ready: Promise<void>;
}

interface PluginContributionController {
  readonly api: ReadPluginApi;
  close(): void;
  commit(): void;
}

export interface ReadCore {
  readonly read: ReadTool;
  registerPlugin(plugin: ReadPlugin): Promise<void>;
  waitForPendingPlugins(): Promise<void>;
}

export function createReadCore(
  presentation:
    | "full"
    | "compact"
    | "disabled"
    | (() => "full" | "compact" | "disabled") = "compact",
  isNestedCall?: (toolCallId: string) => boolean,
): ReadCore {
  const outputReducers: ReadOutputReducer[] = [];
  const pendingPlugins = new Set<Promise<void>>();
  const plugins = new Map<string, RegisteredPlugin>();
  const read = createReadTool(
    () => renderPromptGuidelines(plugins),
    presentation,
    () => renderParameterDescriptions(plugins),
    isNestedCall,
  );
  let registrationQueue = Promise.resolve();

  return {
    read,
    registerPlugin(plugin): Promise<void> {
      const validationError = getPluginValidationError(plugin);

      if (validationError !== undefined) {
        return Promise.reject(validationError);
      }

      const existing = plugins.get(plugin.id);

      if (existing?.plugin === plugin) {
        return existing.ready;
      }

      if (existing !== undefined) {
        return Promise.reject(new Error(`Plugin ${plugin.id} is already registered`));
      }

      const lifecycle: PluginLifecycle = { status: "pending" };
      const parameterDescriptions: ReadParameterDescriptions[] = [];

      const promptGuidelines: PromptDescriptionSource[] = [];
      const contributions = createPluginContributionController(
        plugin.id,
        read,
        promptGuidelines,
        parameterDescriptions,
        outputReducers,
      );
      const ready = registrationQueue.then(async () => {
        try {
          await plugin.setup(contributions.api);
          contributions.commit();
          lifecycle.status = "active";
          return;
        } catch (error) {
          contributions.close();
          throw error;
        }
      });
      const registeredPlugin: RegisteredPlugin = {
        lifecycle,
        plugin,
        promptGuidelines,
        parameterDescriptions,
        ready,
      };

      plugins.set(plugin.id, registeredPlugin);
      pendingPlugins.add(ready);
      registrationQueue = ready.catch(() => {});
      void ready.then(
        () => {
          pendingPlugins.delete(ready);
          return;
        },
        () => {
          pendingPlugins.delete(ready);

          if (plugins.get(plugin.id) === registeredPlugin) {
            plugins.delete(plugin.id);
          }

          return;
        },
      );

      return ready;
    },
    async waitForPendingPlugins(): Promise<void> {
      await Promise.all(pendingPlugins);
    },
  };
}

function getPluginValidationError(plugin: {
  readonly apiVersion: number;
  readonly id: string;
  readonly protocol: string;
}): Error | undefined {
  if (plugin.protocol !== READ_PROTOCOL) {
    return new Error(`Plugin ${plugin.id} uses an unsupported protocol`);
  }

  if (plugin.apiVersion !== READ_API_VERSION) {
    return new Error(`Plugin ${plugin.id} uses an unsupported API version`);
  }

  if (plugin.id.trim().length === 0) {
    return new Error("Plugin ID must not be empty");
  }

  return undefined;
}

function createPluginContributionController(
  pluginId: string,
  read: ReadTool,
  promptGuidelines: PromptDescriptionSource[],
  parameterDescriptions: ReadParameterDescriptions[],
  outputReducers: ReadOutputReducer[],
): PluginContributionController {
  const setupOutputReducers: ReadOutputReducer[] = [];
  const setupParameterDescriptions: ReadParameterDescriptions[] = [];

  const setupPromptGuidelines: PromptDescriptionSource[] = [];
  const setupResourceGuards: ReadResourceGuardRegistration[] = [];
  const setupResolvers: ResourceResolverRegistration[] = [];
  const setupTargetResolvers: TextTargetResolverRegistration[] = [];
  const setupReadHandlers: ReadHandlerRegistration[] = [];
  const setupViews: ReadViewRegistration[] = [];
  const setupFragmentResolvers: FragmentResolverRegistration[] = [];
  const setupReadListeners: ReadCompletionListener[] = [];
  let state: "active" | "closed" | "setup" = "setup";
  const assertAvailable = (): void => {
    if (state === "closed") {
      throw new Error(`Plugin ${pluginId} API is closed`);
    }
  };
  const api: ReadPluginApi = {
    onDidRead(listener) {
      assertAvailable();
      if (typeof listener !== "function") {
        throw new TypeError(`Plugin ${pluginId} provided an invalid Read completion listener`);
      }
      if (state === "setup") setupReadListeners.push(listener);
      else read.registerContributions(pluginId, { readListeners: [listener] });
    },
    addOutputReducer(reducer) {
      assertAvailable();
      if (typeof reducer !== "function") throw new TypeError("Expected an output reducer");
      (state === "setup" ? setupOutputReducers : outputReducers).push(reducer);
    },
    async reduceOutput(result, context, budget) {
      assertAvailable();
      for (const reducer of outputReducers) {
        context.signal?.throwIfAborted();
        const reduced = await reducer(result, context, budget);
        if (reduced !== undefined) return reduced;
      }
      return undefined;
    },
    saveTemporary(text) {
      assertAvailable();
      return read.saveTemporary(text);
    },
    setOutputSaver(saver) {
      assertAvailable();
      read.setOutputSaver(saver);
    },
    read(request, context, audience) {
      assertAvailable();
      return read.execute(request, context, audience);
    },
    readWith(resolver, request, context, audience) {
      assertAvailable();
      return read.executeWith(resolver, request, context, audience);
    },
    addResourceGuard(registration): void {
      assertAvailable();
      if (state === "setup") setupResourceGuards.push(registration);
      else read.registerContributions(pluginId, { resourceGuards: [registration] });
    },
    addResolver(registration): void {
      assertAvailable();
      if (!isResourceResolverRegistration(registration)) {
        throw new TypeError(`Plugin ${pluginId} provided an invalid resource resolver`);
      }
      if (state === "setup") {
        setupResolvers.push(registration);
        return;
      }
      read.registerContributions(pluginId, { resolvers: [registration] });
    },
    addTargetResolver(registration): void {
      assertAvailable();
      if (!isTextTargetResolverRegistration(registration)) {
        throw new TypeError(`Plugin ${pluginId} provided an invalid text target resolver`);
      }
      if (state === "setup") {
        setupTargetResolvers.push(registration);
        return;
      }
      read.registerContributions(pluginId, { targetResolvers: [registration] });
    },
    addHandler(registration): void {
      assertAvailable();

      if (!isReadHandlerRegistration(registration)) {
        throw new TypeError(`Plugin ${pluginId} provided an invalid read handler`);
      }

      if (state === "setup") {
        setupReadHandlers.push(registration);
        return;
      }

      read.registerContributions(pluginId, { handlers: [registration] });
    },
    addView(registration): void {
      assertAvailable();

      if (!isReadViewRegistration(registration)) {
        throw new TypeError(`Plugin ${pluginId} provided an invalid view registration`);
      }

      if (state === "setup") {
        setupViews.push(registration);
        return;
      }

      read.registerContributions(pluginId, { views: [registration] });
    },
    addFragmentResolver(registration): void {
      assertAvailable();

      if (!isFragmentResolverRegistration(registration)) {
        throw new TypeError(`Plugin ${pluginId} provided an invalid fragment resolver`);
      }

      if (state === "setup") {
        setupFragmentResolvers.push(registration);
        return;
      }

      read.registerContributions(pluginId, { fragments: [registration] });
    },
    describe(description): void {
      assertAvailable();

      if (setupParameterDescriptions.length > 0 || parameterDescriptions.length > 0) {
        throw new Error(`Plugin ${pluginId} provides more than one description`);
      }

      const normalized = normalizeParameterDescriptions(description);

      if (state === "setup") {
        setupParameterDescriptions.push(normalized);
        return;
      }

      parameterDescriptions.push(normalized);
    },

    addPromptGuideline(guideline): void {
      assertAvailable();
      const normalized = normalizeDescriptionSource(guideline);

      if (state === "setup") {
        setupPromptGuidelines.push(normalized);
        return;
      }

      promptGuidelines.push(normalized);
    },
  };

  return {
    api,
    close(): void {
      state = "closed";
    },
    commit(): void {
      if (state !== "setup") {
        throw new Error(`Plugin ${pluginId} setup contributions cannot be committed`);
      }

      read.registerContributions(pluginId, {
        resourceGuards: setupResourceGuards,
        resolvers: setupResolvers,
        targetResolvers: setupTargetResolvers,
        handlers: setupReadHandlers,
        views: setupViews,
        fragments: setupFragmentResolvers,
        readListeners: setupReadListeners,
      });
      parameterDescriptions.push(...setupParameterDescriptions);
      outputReducers.push(...setupOutputReducers);

      promptGuidelines.push(...setupPromptGuidelines);
      state = "active";
    },
  };
}

function renderPromptGuidelines(plugins: ReadonlyMap<string, RegisteredPlugin>): readonly string[] {
  const guidelines: string[] = [];

  for (const registeredPlugin of plugins.values()) {
    if (registeredPlugin.lifecycle.status !== "active") {
      continue;
    }

    for (const source of registeredPlugin.promptGuidelines) {
      const guideline = renderDescriptionSource(source);
      if (guideline !== undefined) {
        guidelines.push(guideline);
      }
    }
  }

  return guidelines;
}

function renderParameterDescriptions(
  plugins: ReadonlyMap<string, RegisteredPlugin>,
): ReadParameterText {
  const entries: Partial<Record<keyof ReadParameterDescriptions, string[]>> = {};
  for (const plugin of plugins.values()) {
    if (plugin.lifecycle.status !== "active") continue;
    for (const descriptions of plugin.parameterDescriptions) {
      for (const parameter of Object.keys(descriptions) as (keyof ReadParameterDescriptions)[]) {
        const source = descriptions[parameter];
        if (source === undefined) continue;
        const description = renderDescriptionSource(source);
        if (description !== undefined) (entries[parameter] ??= []).push(description);
      }
    }
  }
  return Object.fromEntries(
    Object.entries(entries).map(([parameter, descriptions]) => [
      parameter,
      [...new Set(descriptions.flatMap((description) => description.split("\n")))].join("\n"),
    ]),
  );
}

function normalizeParameterDescriptions(value: unknown): ReadParameterDescriptions {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Read plugin parameter descriptions must be an object");
  }
  const entries = Object.entries(value);
  if (entries.length === 0) throw new Error("Read plugin parameter descriptions are empty");
  const normalized: Partial<Record<keyof ReadParameterDescriptions, PromptDescriptionSource>> = {};
  for (const [parameter, source] of entries) {
    if (!Object.hasOwn(readParameters.properties, parameter)) {
      throw new Error(`Read plugin description names an unknown parameter: ${parameter}`);
    }
    normalized[parameter as keyof ReadParameterDescriptions] = normalizeDescriptionSource(source);
  }
  return normalized;
}

function normalizeDescriptionSource(value: unknown): PromptDescriptionSource {
  if (typeof value === "string") {
    return normalizeDescription(value);
  }

  if (typeof value === "function") {
    return value as () => string | undefined;
  }

  throw new TypeError("Read plugin prompt description must be a string or callback");
}

function renderDescriptionSource(source: PromptDescriptionSource): string | undefined {
  if (typeof source === "string") {
    return source;
  }

  const value: unknown = source();
  return value === undefined ? undefined : normalizeDescription(value);
}

function normalizeDescription(value: unknown): string {
  if (typeof value !== "string") {
    throw new TypeError("Read plugin prompt description must be a string");
  }

  const lines = value
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .split("\n")
    .map((line) => line.trimEnd());

  while (lines[0]?.trim().length === 0) {
    lines.shift();
  }

  while (lines.at(-1)?.trim().length === 0) {
    lines.pop();
  }

  const description = lines.join("\n");

  if (description.trim().length === 0) {
    throw new Error("Read plugin prompt description is empty");
  }

  return description;
}
