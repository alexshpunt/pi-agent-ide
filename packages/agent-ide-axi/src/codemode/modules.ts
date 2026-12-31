import type { Host } from "agent-ide-host";

import type { ModuleContext } from "#src/module-context.ts";
import { registerReadFunction } from "#src/read-function.ts";
import {
  configuredFeatureFlags,
  type PiAgentIdeExtensionsConfig,
  readPiAgentIdeExtensionsConfig,
  resolvePiAgentIdeExtensionsConfigPaths,
} from "#src/settings/extensions-config.ts";
import { selectModules, type SelectableModule } from "#src/settings/module-selection.ts";
import { loadImageTools } from "./image-tools.ts";
import { registerPackages } from "./packages/register.ts";
import { ScriptHost, type ScriptHostOptions } from "./script-host.ts";

interface ScriptModule extends SelectableModule {
  readonly register: (host: Host, context: ModuleContext) => Promise<unknown>;
}

/**
 * The modules that work without Pi, with the IDs that extensions.json uses. The order is the one of
 * Pi Agent IDE.
 */
const MODULES: readonly ScriptModule[] = [
  module("ide.core", () => import("#src/core/extension.ts")),
  module("ide.languages", () => import("#src/languages/index.ts")),
  module("read.core", () => import("pi-agent-read/core")),
  module("ide.documentation", () => import("#src/documentation/extension.ts"), "read.core"),
  module("read.filesystem", () => import("pi-agent-filesystem"), "read.core", "editor.core"),
  module("read.ssh", () => import("#src/backend/ssh-registration.ts"), "read.filesystem"),
  {
    id: "read.filesystem.image",
    dependencies: ["read.filesystem"],
    register: async (host) =>
      (await import("pi-agent-filesystem/image")).default(host, loadImageTools),
  },
  module("read.filesystem.text", () => import("pi-agent-filesystem/text"), "read.filesystem"),
  module("ide.github", () => import("#src/github/extension.ts"), "read.core", "editor.core"),
  module("ide.linear", () => import("#src/linear/extension.ts"), "read.core", "editor.core"),
  module("read.web", () => import("#src/backend/web-registration.ts"), "read.core"),
  module("read.web.html", () => import("pi-agent-web/html"), "read.web"),
  {
    id: "read.web.image",
    dependencies: ["read.web"],
    register: async (host) => (await import("pi-agent-web/image")).default(host, loadImageTools),
  },
  module("read.web.text", () => import("pi-agent-web/text"), "read.web"),
  module("editor.core", () => import("pi-agent-text-editor/core")),
  module("ide.programs", () => import("#src/programs/index.ts")),
  module("ide.formatter", () => import("#src/backend/formatter-registration.ts"), "ide.core"),
  module("ide.lint", () => import("#src/backend/lint-registration.ts"), "ide.core"),
  module("ide.lsp", () => import("#src/backend/lsp-registration.ts"), "ide.core", "read.core"),
  module("ide.processes", () => import("#src/processes/extension.ts")),
  module(
    "ide.terminal",
    () => import("#src/terminal/extension.ts"),
    "ide.processes",
    "read.core",
    "editor.core",
  ),
];

/** The host for the modules in a folder, and the settings of the user for them. */
export async function createModuleHost(
  options: Omit<ScriptHostOptions, "flags">,
): Promise<{ readonly host: ScriptHost; readonly config: PiAgentIdeExtensionsConfig }> {
  const config = await readPiAgentIdeExtensionsConfig(
    resolvePiAgentIdeExtensionsConfigPaths(process.env, undefined, options.cwd),
  );
  return { host: new ScriptHost({ ...options, flags: configuredFeatureFlags(config) }), config };
}

/** Registers the modules that the settings of the user leave on, and then the installed packages. */
export async function registerScriptModules(
  host: Host,
  config: PiAgentIdeExtensionsConfig,
  packageLimitMs?: number,
): Promise<void> {
  registerReadFunction(host);
  // The settings can name a module that only Pi has.
  const known = new Set(MODULES.map(({ id }) => id));
  const enabled = config.enabled.filter((id) => known.has(id));
  const context: ModuleContext = { preferences: config.preferences ?? {} };
  for (const selected of selectModules(MODULES, config.disabled, enabled).enabled)
    await selected.register(host, context);
  await registerPackages(host, packageLimitMs);
}

function module(
  id: string,
  load: () => Promise<{ default: (host: Host) => unknown }>,
  ...dependencies: readonly string[]
): ScriptModule {
  return { id, dependencies, register: async (host) => (await load()).default(host) };
}
