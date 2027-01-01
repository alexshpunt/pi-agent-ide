import { connectDoctorPlugin } from "pi-agent-doctor/api/connect-plugin";
import { connectIdePlugin } from "#src/api/connect-plugin.ts";
import { resolveExternalToolProjectRoot } from "#src/api/tool-config.ts";
import path from "node:path";
import { IDE_API_VERSION, IDE_PROTOCOL, type IdePlugin } from "#src/api/plugin-protocol.ts";
import type { IdeTool } from "#src/api/toolchain.ts";
import { readAgentIdeSetting, SETTINGS_UNAVAILABLE } from "#src/api/settings.ts";
import { LSP_RECIPES } from "./catalog.ts";
import { LSP_IDLE_TIMEOUT_SETTING, lspIdleTimeoutMs } from "./idle-timeout.ts";
import {
  LSP_LOW_MEMORY_SETTING,
  LSP_RESTART_MEMORY_SETTING,
  lspServerLimits,
  RUST_ANALYZER_IDLE_TIMEOUT_SETTING,
  RUST_ANALYZER_MAX_INSTANCES_SETTING,
  TYPESCRIPT_MAX_INSTANCES_SETTING,
  type LspServerLimits,
} from "#src/lsp/servers/server-limits.ts";
import { findAffectedFiles } from "./affected-files.ts";
import { createLspDiagnosticSource } from "./diagnostic-source.ts";
import { lspDoctorPlugin } from "./doctor-plugin.ts";
import { createLspCompiler, LspManager, LspServerRegistry } from "#src/lsp/servers/index.ts";
import { registerLspTool } from "./tool-lsp.ts";
import { connectTextEditorPlugin } from "pi-agent-text-editor/api/connect-plugin";
import {
  TEXT_EDITOR_PROTOCOL,
  TEXT_EDITOR_API_VERSION,
} from "pi-agent-text-editor/api/plugin-protocol";

import type { Host } from "agent-ide-host";

/** Backend-neutral language server transport for root registration bridges. */
import type { LspWorkspaceOwner } from "#src/lsp/servers/workspace-owner.ts";
import { SharedStartup, waitWithSignal } from "#src/lsp/servers/abort.ts";
import { LspSharedServers } from "#src/lsp/servers/shared-servers.ts";
export type { LspWorkspaceOwner } from "#src/lsp/servers/workspace-owner.ts";
export {
  filesContainingArguments,
  filesContainingOutput,
} from "#src/lsp/servers/files-containing.ts";
export type {
  LspFileWatcherSubscriptions,
  WatchPattern,
  WatchedFileChange,
} from "#src/lsp/servers/file-watchers.ts";
export type { LspOwnerTransport, LspOwnedProcess } from "#src/lsp/servers/owner-transport.ts";
export { LspServerRegistry } from "#src/lsp/servers/registry.ts";
export { LSP_RECIPES } from "./catalog.ts";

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

export default async function registerLsp(host: Host): Promise<void> {
  await registerLspWithOwner(host);
}

/** Register ordinary LSP tools, optionally using explicit workspace-owner hooks. */
export async function registerLspWithOwner(
  host: Host,
  owner?: LspRegistrationOwner,
): Promise<void> {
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
        const idleTimeoutMs = await readIdleTimeoutMs(host, cwd);
        const limits = await readServerLimits(host, cwd);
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

      api.addDiagnosticSource({
        ...createLspDiagnosticSource(managerFor, resolveLspProject),
        affectedFiles: (filePath, edit) => findAffectedFiles(managerForFile, filePath, edit),
      });
    },
  } satisfies IdePlugin;
  host.on("session_shutdown", async () => {
    disposed = true;
    await Promise.allSettled(
      [...managers.values()].map(async (ready) => {
        if (!ready.settled) ready.controller.abort(new Error("LSP session has ended"));
        await (await ready.promise).shutdownAll();
      }),
    );
    managers.clear();
  });

  registerLspTool(host, managerForFile);
  await Promise.all([
    connectIdePlugin(host, idePlugin),
    connectTextEditorPlugin(host, {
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
      },
    }),
    connectDoctorPlugin(host, lspDoctorPlugin),
  ]);
}

/** Read the idle timeout for this workspace; without an Agent IDE settings host use the default. */
async function readIdleTimeoutMs(host: Host, cwd: string): Promise<number> {
  try {
    const { value } = await readAgentIdeSetting(host.events, LSP_IDLE_TIMEOUT_SETTING, cwd);
    if (typeof value !== "string") throw new Error(`Invalid ${LSP_IDLE_TIMEOUT_SETTING} setting`);
    return lspIdleTimeoutMs(value);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === SETTINGS_UNAVAILABLE)
      return lspIdleTimeoutMs("");
    throw error;
  }
}

/** Read the instance, idle and memory limits for this workspace; without a settings host use the defaults. */
async function readServerLimits(host: Host, cwd: string): Promise<LspServerLimits> {
  const read = async (id: string): Promise<string> => {
    try {
      const { value } = await readAgentIdeSetting(host.events, id, cwd);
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
