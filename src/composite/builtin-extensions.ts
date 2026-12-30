import type { Host } from "agent-ide-host";
import type { LoadImageTools } from "pi-agent-image";

import type { BuiltinExtension } from "#src/composite/selection.ts";
import { loadPiImageTools } from "#src/images/pi-image-tools.ts";
import { moduleLabels } from "./module-labels.ts";

/**
 * Built-ins in their established registration order. Loading the catalog does not
 * import plugin code; only selected registrations load their modules.
 */
export const BUILTIN_EXTENSIONS: readonly BuiltinExtension[] = [
  builtin("ide.core", () => import("#src/core/extension.ts")),
  builtin("ide.tips", () => import("#src/tips/extension.ts")),
  builtin("ide.doctor", () => import("#src/backend/doctor-registration.ts")),
  builtin("ide.languages", () => import("agent-ide-axi/languages"), ["ide.doctor"]),
  builtin("read.core", () => import("#src/extensions/pi-agent-read/index.ts")),
  builtin(
    "ide.documentation",
    async () => {
      const { default: register } = await import("agent-ide-axi/documentation/extension");
      return { default: (pi) => register(pi) };
    },
    ["read.core"],
  ),
  builtin("read.filesystem", () => import("pi-agent-filesystem"), ["read.core", "editor.core"]),
  builtin("read.ssh", () => import("agent-ide-axi/backend/ssh-registration"), ["read.filesystem"]),
  builtin(
    "read.filesystem.image",
    async () => withPiImageTools(await import("pi-agent-filesystem/image")),
    ["read.filesystem"],
  ),
  builtin("read.filesystem.text", () => import("pi-agent-filesystem/text"), ["read.filesystem"]),
  builtin("ide.github", () => import("agent-ide-axi/github/extension"), [
    "read.core",
    "editor.core",
  ]),
  builtin("ide.linear", () => import("agent-ide-axi/linear/extension"), [
    "read.core",
    "editor.core",
  ]),
  builtin("read.web", () => import("agent-ide-axi/backend/web-registration"), ["read.core"]),
  builtin("read.web.html", () => import("pi-agent-web/html"), ["read.web"]),
  builtin("read.web.image", async () => withPiImageTools(await import("pi-agent-web/image")), [
    "read.web",
  ]),
  builtin("read.web.text", () => import("pi-agent-web/text"), ["read.web"]),
  builtin(
    "editor.renderer",
    () => import("#src/extensions/pi-agent-text-editor/renderer/index.ts"),
    ["editor.core"],
  ),
  builtin("editor.core", () => import("#src/extensions/pi-agent-text-editor/index.ts")),
  builtin("ide.programs", () => import("#src/programs/index.ts")),
  builtin("search.semantic", () => import("#src/semantic/index.ts")),
  builtin("ide.formatter", () => import("agent-ide-axi/backend/formatter-registration"), [
    "ide.core",
  ]),
  builtin("ide.lint", () => import("agent-ide-axi/backend/lint-registration"), ["ide.core"]),
  builtin("ide.lsp", () => import("#src/plugins/pi-agent-ide-lsp/index.ts"), [
    "ide.core",
    "read.core",
  ]),
  builtin("ide.processes", () => import("#src/plugins/pi-agent-ide-processes/index.ts")),
  builtin("ide.terminal", () => import("#src/plugins/pi-agent-ide-terminal/index.ts"), [
    "ide.processes",
    "read.core",
    "editor.core",
  ]),
];

/** Defer module loading until the selected built-in is registered. */
function builtin(
  id: keyof typeof moduleLabels,
  load: () => Promise<{ default: BuiltinExtension["register"] }>,
  dependencies: readonly string[] = [],
  defaultEnabled = true,
): BuiltinExtension {
  return {
    id,
    name: moduleLabels[id][0],
    description: moduleLabels[id][1],
    dependencies,
    async register(pi, context) {
      const extension = await load();
      await extension.default(pi, context);
    },
    ...(defaultEnabled ? {} : { defaultEnabled: false }),
  };
}

/** The module of images gets the image tools of Pi. */
function withPiImageTools({
  default: register,
}: {
  readonly default: (host: Host, loadImageTools: LoadImageTools) => Promise<void>;
}): { default: BuiltinExtension["register"] } {
  return { default: (pi) => register(pi, loadPiImageTools) };
}
