import { connectDoctorPlugin } from "pi-agent-doctor/api/connect-plugin";
import { createSourceMappedTextReadHandler } from "pi-agent-ide/api/code-view";
import { connectIdePlugin } from "pi-agent-ide/api/connect-plugin";
import { resolveExternalToolProjectRoot } from "pi-agent-ide/api/tool-config";
import path from "node:path";
import { IDE_API_VERSION, IDE_PROTOCOL, type IdePlugin } from "pi-agent-ide/api/plugin-protocol";
import type { IdeTool } from "pi-agent-ide/api/toolchain";
import { connectReadPlugin } from "pi-agent-read/api/connect-plugin";
import {
  READ_API_VERSION,
  READ_PROTOCOL,
  type ReadPlugin,
} from "pi-agent-read/api/plugin-protocol";
import { connectSearchPlugin } from "pi-agent-search/api/connect-plugin";
import { SEARCH_API_VERSION, SEARCH_PROTOCOL } from "pi-agent-search/api/plugin-protocol";

import { readAgentIdeSetting, SETTINGS_UNAVAILABLE } from "pi-agent-ide/api/settings";
import { LSP_RECIPES } from "./src/catalog.ts";
import { LSP_IDLE_TIMEOUT_SETTING, lspIdleTimeoutMs } from "./src/idle-timeout.ts";
import {
  LSP_LOW_MEMORY_SETTING,
  LSP_RESTART_MEMORY_SETTING,
  lspServerLimits,
  RUST_ANALYZER_IDLE_TIMEOUT_SETTING,
  RUST_ANALYZER_MAX_INSTANCES_SETTING,
  TYPESCRIPT_MAX_INSTANCES_SETTING,
  type LspServerLimits,
} from "./src/lsp/server-limits.ts";
import { createLspDiagnosticSource } from "./src/diagnostic-source.ts";
import { lspDoctorPlugin } from "./src/doctor-plugin.ts";
import { createLspCompiler, LspManager, LspServerRegistry } from "./src/lsp/index.ts";
import { createLspSearchResolver } from "./src/search-resolver.ts";
import { registerLspTool } from "./src/tool-lsp.ts";
import { registerLspSearchTool, type LspSearchRuntime } from "./src/tool-lsp-search.ts";
import { connectResultTargets } from "pi-agent-resource";
import { NameCaptures } from "./src/name-captures.ts";
import { prepareSymbolRename } from "./src/rename-plan.ts";
import { connectTextEditorPlugin } from "pi-agent-text-editor/api/connect-plugin";
import {
  TEXT_EDITOR_PROTOCOL,
  TEXT_EDITOR_API_VERSION,
} from "pi-agent-text-editor/api/plugin-protocol";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Backend-neutral language server transport for root registration bridges. */
import type { LspWorkspaceOwner } from "./src/lsp/workspace-owner.ts";
import { SharedStartup, waitWithSignal } from "./src/lsp/abort.ts";
import { LspSharedServers } from "./src/lsp/shared-servers.ts";
export type { LspWorkspaceOwner } from "./src/lsp/workspace-owner.ts";
export { filesContainingArguments, filesContainingOutput } from "./src/lsp/files-containing.ts";
export type {
  LspFileWatcherSubscriptions,
  WatchPattern,
  WatchedFileChange,
} from "./src/lsp/file-watchers.ts";
export type { LspOwnerTransport, LspOwnedProcess } from "./src/lsp/owner-transport.ts";
export { LspServerRegistry } from "./src/lsp/registry.ts";
export { LSP_RECIPES } from "./src/catalog.ts";

/** Resource-owner hooks for root registration without backend imports in the LSP package. */
export interface LspRegistrationOwner {
  loadRegistry(cwd: string, external: boolean, signal?: AbortSignal): Promise<LspServerRegistry>;
  workspace(cwd: string): LspWorkspaceOwner | undefined;
  resolveProject(
    filePath: string,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<{ cwd: string; external: boolean } | undefined>;
}

export default async function registerLsp(pi: ExtensionAPI): Promise<void> {
  await registerLspWithOwner(pi);
}

/** Register ordinary LSP tools, optionally using explicit workspace-owner hooks. */
export async function registerLspWithOwner(
  pi: ExtensionAPI,
  owner?: LspRegistrationOwner,
): Promise<void> {
  const nameCaptures = new NameCaptures();
  const resultTargets = connectResultTargets(pi);
  let resolveSearchRuntime!: (value: LspSearchRuntime) => void;
  const searchRuntime = new Promise<LspSearchRuntime>(
    (resolve) => (resolveSearchRuntime = resolve),
  );
  const managers = new Map<string, SharedStartup<LspManager>>();
  const sharedServers = new LspSharedServers();
  let disposed = false;
  const managerFor = async (
    cwd: string,
    external = false,
    signal?: AbortSignal,
  ): Promise<LspManager> => {
    signal?.throwIfAborted();
    if (disposed) throw new Error("LSP session has ended");
    const key = JSON.stringify([cwd, external]);
    let ready = managers.get(key);
    if (ready?.controller.signal.aborted) {
      await waitWithSignal(
        ready.promise.catch(() => undefined),
        signal,
      );
      if (managers.get(key) === ready) managers.delete(key);
      return managerFor(cwd, external, signal);
    }
    if (!ready) {
      ready = new SharedStartup(async (startupSignal) => {
        const registry = owner
          ? await owner.loadRegistry(cwd, external, startupSignal)
          : await loadRegistry(cwd, external, startupSignal);
        const idleTimeoutMs = await readIdleTimeoutMs(pi, cwd);
        const limits = await readServerLimits(pi, cwd);
        startupSignal.throwIfAborted();
        if (disposed) throw new Error("LSP session has ended");
        return LspManager.init(registry, owner?.workspace(cwd), {
          idleTimeoutMs,
          sharedServers,
          limits,
        });
      });
      const pending = ready;
      managers.set(key, pending);
      void pending.promise.catch(() => {
        if (managers.get(key) === pending) managers.delete(key);
      });
    }
    return ready.wait(signal);
  };
  const resolveLspProject = async (filePath: string, cwd: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (owner) return owner.resolveProject(filePath, cwd, signal);
    const projectRoot = await resolveExternalToolProjectRoot(
      cwd,
      filePath,
      "lsp-servers",
      LSP_RECIPES,
      signal,
    );
    signal?.throwIfAborted();
    return projectRoot === undefined
      ? undefined
      : { cwd: projectRoot, external: projectRoot !== path.resolve(cwd) };
  };

  const managerForFile = async (
    cwd: string,
    filePath?: string,
    signal?: AbortSignal,
  ): Promise<LspManager> => {
    signal?.throwIfAborted();
    if (!filePath) return managerFor(cwd, false, signal);
    const project = await resolveLspProject(filePath, cwd, signal);
    signal?.throwIfAborted();
    if (!project) throw new Error("No language server project for this source");
    return managerFor(project.cwd, project.external, signal);
  };
  const compiler = {
    ...createLspCompiler(managerForFile),
    name: "pi-agent-ide-lsp",
    priority: 200,
  } satisfies IdeTool;
  const idePlugin = {
    protocol: IDE_PROTOCOL,
    apiVersion: IDE_API_VERSION,
    id: "lsp",
    setup(api): void {
      api.addTool(compiler);

      api.addDiagnosticSource(createLspDiagnosticSource(managerFor, resolveLspProject));
    },
  } satisfies IdePlugin;
  pi.on("session_shutdown", async () => {
    disposed = true;
    await Promise.allSettled(
      [...managers.values()].map(async (ready) => {
        if (!ready.settled) ready.controller.abort(new Error("LSP session has ended"));
        await (await ready.promise).shutdownAll();
      }),
    );
    managers.clear();
  });

  registerLspTool(pi, managerForFile);
  const readPlugin = {
    protocol: READ_PROTOCOL,
    apiVersion: READ_API_VERSION,
    id: "lsp",
    setup(api) {
      api.addHandler({
        stage: "read",
        when: { resolvedBy: "any", contentKind: "text" },
        handler: createSourceMappedTextReadHandler(),
      });
    },
  } satisfies ReadPlugin;

  await Promise.all([
    connectIdePlugin(pi, idePlugin),
    connectTextEditorPlugin(pi, {
      protocol: TEXT_EDITOR_PROTOCOL,
      apiVersion: TEXT_EDITOR_API_VERSION,
      id: "lsp-declarations",
      setup(api) {
        api.onDidEdit(async (completion) => {
          await Promise.all(
            [...managers.values()]
              .filter((ready) => ready.settled)
              .map((ready) =>
                ready.promise.then(
                  (manager) =>
                    manager.syncEditedSource(completion.source, completion.after.content),
                  () => undefined,
                ),
              ),
          );
        });
        api.tool("replace").addHandler({
          stage: "text-pre-edit",
          when: (input) => nameCaptures.matches(input),
          handler: (state) =>
            prepareSymbolRename(state, managerForFile, nameCaptures, resultTargets) ?? state,
        });
      },
    }),
    connectReadPlugin(pi, readPlugin),
    connectDoctorPlugin(pi, lspDoctorPlugin),
    connectSearchPlugin(pi, {
      protocol: SEARCH_PROTOCOL,
      apiVersion: SEARCH_API_VERSION,
      id: "lsp-search",
      setup(api): void {
        // Not registered with search: lsp_search runs it through the shared execution core.
        resolveSearchRuntime({
          api,
          resolver: createLspSearchResolver(
            managerForFile,
            api.registerSelection,
            undefined,
            nameCaptures,
          ),
        });
      },
    }),
    registerLspSearchTool(pi, searchRuntime),
  ]);
}

/** Read the idle timeout for this workspace; without an Agent IDE settings host use the default. */
async function readIdleTimeoutMs(pi: ExtensionAPI, cwd: string): Promise<number> {
  try {
    const { value } = await readAgentIdeSetting(pi.events, LSP_IDLE_TIMEOUT_SETTING, cwd);
    if (typeof value !== "string") throw new Error(`Invalid ${LSP_IDLE_TIMEOUT_SETTING} setting`);
    return lspIdleTimeoutMs(value);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === SETTINGS_UNAVAILABLE)
      return lspIdleTimeoutMs("");
    throw error;
  }
}

/** Read the instance, idle and memory limits for this workspace; without a settings host use the defaults. */
async function readServerLimits(pi: ExtensionAPI, cwd: string): Promise<LspServerLimits> {
  const read = async (id: string): Promise<string> => {
    try {
      const { value } = await readAgentIdeSetting(pi.events, id, cwd);
      if (typeof value !== "string") throw new Error(`Invalid ${id} setting`);
      return value;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === SETTINGS_UNAVAILABLE)
        return "";
      throw error;
    }
  };
  const [
    rustAnalyzerMaxInstances,
    rustAnalyzerIdleMinutes,
    typescriptMaxInstances,
    lowMemoryGigabytes,
    restartMemoryGigabytes,
  ] = await Promise.all([
    read(RUST_ANALYZER_MAX_INSTANCES_SETTING),
    read(RUST_ANALYZER_IDLE_TIMEOUT_SETTING),
    read(TYPESCRIPT_MAX_INSTANCES_SETTING),
    read(LSP_LOW_MEMORY_SETTING),
    read(LSP_RESTART_MEMORY_SETTING),
  ]);
  return lspServerLimits({
    rustAnalyzerMaxInstances,
    rustAnalyzerIdleMinutes,
    typescriptMaxInstances,
    lowMemoryGigabytes,
    restartMemoryGigabytes,
  });
}

async function loadRegistry(
  cwd: string,
  external: boolean,
  signal?: AbortSignal,
): Promise<LspServerRegistry> {
  const configDirectory = external ? cwd : (process.env.PI_AGENT_IDE_CONFIG_DIR ?? cwd);
  return LspServerRegistry.fromPackageDir(configDirectory, {
    signal,
    includeGlobal: !external,
    requireBuiltInEvidence: external,
    recipes: LSP_RECIPES,
  });
}
