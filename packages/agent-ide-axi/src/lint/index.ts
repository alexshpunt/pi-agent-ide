import { configuredExecutableName, resolveExternalToolProjectRoot } from "#src/api/tool-config.ts";
import { connectDoctorPlugin } from "pi-agent-doctor/api/connect-plugin";
import { connectIdePlugin } from "#src/api/connect-plugin.ts";
import { IDE_API_VERSION, IDE_PROTOCOL, type IdePlugin } from "#src/api/plugin-protocol.ts";
import type { IdeTool } from "#src/api/toolchain.ts";
import path from "node:path";
import { LINTER_RECIPES } from "./catalog.ts";
import { createCommandLinter, runConfiguredLinter } from "./command-linter.ts";
import { lintDoctorPlugin } from "./doctor-plugin.ts";
import { LintCommandRegistry } from "./registry.ts";

import type { Host } from "agent-ide-host";
import type { ConfiguredLinterContext, ConfiguredLintResult } from "./command-linter.ts";
import type { LinterCommandConfig } from "#src/api/tool-config.ts";
export { LintCommandRegistry } from "./registry.ts";
export { LINTER_RECIPES } from "./catalog.ts";
export { runConfiguredLinter } from "./command-linter.ts";
export type { ConfiguredLinterContext, ConfiguredLintResult } from "./command-linter.ts";

/** Keep lint project selection, configuration and execution with the source owner. */
export interface LintRuntime {
  resolveProject(
    source: string,
    cwd: string,
  ): Promise<{ projectRoot: string; external: boolean } | undefined>;
  loadRegistry(cwd: string, external: boolean): Promise<LintCommandRegistry>;
  run(config: LinterCommandConfig, context: ConfiguredLinterContext): Promise<ConfiguredLintResult>;
}

export default async function registerLint(host: Host): Promise<void> {
  await registerLintWithOwner(host);
}

/** Register ordinary lint checks and diagnostic resources with optional owner callbacks. */
export async function registerLintWithOwner(host: Host, runtime?: LintRuntime): Promise<void> {
  const registries = new Map<string, Promise<LintCommandRegistry>>();
  const registryFor = (cwd: string, external = false): Promise<LintCommandRegistry> => {
    const key = JSON.stringify([cwd, external]);
    let registry = registries.get(key);
    if (registry === undefined) {
      registry = runtime ? runtime.loadRegistry(cwd, external) : loadRegistry(cwd, external);
      registries.set(key, registry);
    }
    return registry;
  };
  const resolveProject = async (filePath: string, cwd: string) => {
    if (runtime) return runtime.resolveProject(filePath, cwd);
    if (filePath.includes("://") || cwd.includes("://"))
      throw Object.assign(new Error("Linter requires its resource owner"), {
        code: "UNSUPPORTED_SOURCE",
      });
    const projectRoot = await resolveExternalToolProjectRoot(
      cwd,
      filePath,
      "linters",
      LINTER_RECIPES,
    );
    return projectRoot === undefined
      ? undefined
      : { projectRoot, external: projectRoot !== path.resolve(cwd) };
  };

  const linter = {
    kind: "linter",
    name: "pi-agent-ide-lint",
    priority: 200,
    extensions: ["*"],
    detect: async (context) => {
      await registryFor(context.cwd);
      return true;
    },
    async lint(input, context) {
      const project = await resolveProject(input.filePath, context.cwd);
      if (project === undefined) return { ok: true, diagnostics: [] };
      const readyRegistry = await registryFor(project.projectRoot, project.external);
      return createCommandLinter(readyRegistry, runtime?.run).lint(input, {
        cwd: project.projectRoot,
      });
    },
  } satisfies IdeTool;
  const idePlugin = {
    protocol: IDE_PROTOCOL,
    apiVersion: IDE_API_VERSION,
    id: "lint",
    setup(api): void {
      api.addTool(linter);

      api.addDiagnosticSource({
        id: "lint",
        async diagnose(filePath, context) {
          const project = await resolveProject(filePath, context.cwd);
          if (project === undefined)
            return {
              status: "unavailable",
              diagnostics: [],
              reason: "No linter project found for this file",
            };
          const registry = await registryFor(project.projectRoot, project.external);
          context.signal.throwIfAborted();
          const config = registry.resolve(filePath, project.projectRoot);
          if (!config)
            return {
              status: "unavailable",
              diagnostics: [],
              reason: "No linter configured for this file",
            };
          const source = configuredExecutableName(config.check.command);
          const result = await (runtime?.run ?? runConfiguredLinter)(config, {
            projectRoot: project.projectRoot,
            filePath,
            signal: context.signal,
          });
          return !result.ok && result.diagnostics.length === 0
            ? {
                status: "unavailable",
                diagnostics: [],
                reason: result.failure ?? "Lint check failed",
                source,
              }
            : { status: "ready", diagnostics: result.diagnostics, source };
        },
      });
    },
  } satisfies IdePlugin;

  await Promise.all([
    connectIdePlugin(host, idePlugin),
    connectDoctorPlugin(host, lintDoctorPlugin),
  ]);
}

async function loadRegistry(cwd: string, external: boolean): Promise<LintCommandRegistry> {
  const configDirectory = external ? cwd : (process.env.PI_AGENT_IDE_CONFIG_DIR ?? cwd);
  return LintCommandRegistry.fromDirectory(configDirectory, {
    includeGlobal: !external,
    requireBuiltInEvidence: true,
  });
}
