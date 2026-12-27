import { isDeepStrictEqual } from "node:util";
import {
  createCodemodeExtension,
  type ExtensionAPI,
  type ToolDefinition,
  type ToolInfo,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { CODEMODE } from "#src/composite/codemode-only.ts";
import { withoutGuideAttachments } from "#src/documentation/attachment.ts";

function isBuiltinCodemode(tool: ToolInfo): boolean {
  return (
    tool.name === "codemode" &&
    tool.sourceInfo.source === "builtin" &&
    tool.sourceInfo.path === "builtin:codemode"
  );
}

function withCodemodeGuideFiltering(
  renderers: ToolRenderers | undefined,
): ToolRenderers | undefined {
  const renderResult = renderers?.renderResult;
  if (!renderResult) return renderers;
  return {
    ...renderers,
    renderResult: (result, options, theme, context) =>
      renderResult(withoutGuideAttachments(result), options, theme, context),
  };
}

/**
 * Preserve native IDE contracts and presentation for matching local MCP forwarding aliases.
 * Unnamespaced aliases opt into this contract by copying one IDE tool's description and schema.
 * Local wrappers with conflicting behavior must not advertise that same contract.
 * Load IDE before the alias owner: Pi keeps the first extension's executable definition.
 * Builtin Codemode aliases reuse Pi's shipped renderer only; execution and custom renderer overrides
 * are not captured or replaced.
 */
export function registerIdeAliasCompatibility(
  pi: ExtensionAPI,
  definitions: ReadonlyMap<string, ToolDefinition>,
): (name: string) => string | undefined {
  const source = (name: string): string | undefined => {
    if (!name.startsWith("mcp__")) return undefined;
    const tools = pi.getAllTools();
    const alias = tools.find((tool) => tool.name === name);
    // Real MCP servers own their namespace. A matching suffix alone proves nothing.
    if (!alias || alias.namespace || alias.exposure === "hidden") return undefined;
    const matches = tools.filter(
      (tool) =>
        ((definitions.has(tool.name) && tool.namespace?.name.startsWith("ide_") === true) ||
          isBuiltinCodemode(tool)) &&
        tool.exposure !== "hidden" &&
        tool.description === alias.description &&
        isDeepStrictEqual(tool.parameters, alias.parameters),
    );
    return matches.length === 1 ? matches[0]?.name : undefined;
  };
  let codemodeRenderers: ToolRenderers | undefined;
  pi.registerToolRenderer((name, next) => {
    if (name === "codemode" && pi.getAllTools().some(isBuiltinCodemode))
      return withCodemodeGuideFiltering(next());
    const native = source(name);
    if (native !== "codemode") return native === undefined ? next() : definitions.get(native);
    if (!codemodeRenderers) {
      // Capture Pi's shipped presentation through its public factory, never its execution/ownership.
      // The factory only registers a definition; none of its executor/settings closures run here.
      void createCodemodeExtension()({
        ...pi,
        registerTool: (definition) => {
          const { renderShell, renderCall, renderResult } = definition as ToolDefinition;
          codemodeRenderers = { renderShell, renderCall, renderResult };
        },
      });
    }
    return codemodeRenderers ? withCodemodeGuideFiltering(codemodeRenderers) : next();
  });
  pi.on("before_agent_start", () => {
    for (const alias of pi.getAllTools()) {
      const native = source(alias.name);
      const definition = native === undefined ? undefined : definitions.get(native);
      if (!definition) continue;
      const descriptors = Object.getOwnPropertyDescriptors(definition);
      // Preserve live metadata getters and outputSchema without presenting a second IDE contract.
      delete descriptors.namespace;
      descriptors.name = {
        value: alias.name,
        enumerable: true,
        configurable: true,
        writable: true,
      };
      descriptors.exposure = {
        // Deferred aliases remain callable by scripts without duplicating the Codemode catalogue.
        value: alias.exposure === "model-only" ? alias.exposure : "deferred",
        enumerable: true,
        configurable: true,
        writable: true,
      };
      const prepareLoadout: ToolDefinition["prepareLoadout"] = (loadout) => {
        const changes = definition.prepareLoadout?.(loadout);
        // Scripts reach the source tool, and a direct declaration would repeat its contract. The
        // alias stays active, so the connector keeps its route and wire remapping.
        if (!loadout.declared.some(({ name }) => name === definition.name || name === CODEMODE))
          return changes;
        return {
          ...changes,
          hiddenDeclarations: [...(changes?.hiddenDeclarations ?? []), alias.name],
        };
      };
      descriptors.prepareLoadout = {
        value: prepareLoadout,
        enumerable: true,
        configurable: true,
        writable: true,
      };
      const execute: ToolDefinition["execute"] = async (_id, args, signal, onUpdate, ctx) => {
        const { result, isError } = await ctx.executeTool(definition.name, args, {
          signal,
          onUpdate,
        });
        // Pi already charges nested usage to the parent call.
        const { usage: _nestedUsage, ...own } = result;
        return { ...own, isError };
      };
      descriptors.execute = {
        value: execute,
        enumerable: true,
        configurable: true,
        writable: true,
      };
      const forwarded = Object.defineProperties({}, descriptors) as ToolDefinition;
      // Same-name registration preserves activation; do not enable an inactive source or alias.
      pi.registerTool(forwarded);
    }
  });
  return source;
}
