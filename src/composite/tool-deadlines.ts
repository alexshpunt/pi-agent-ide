import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ideToolTimeoutMs, runWithToolDeadline } from "pi-agent-resource";

/** Ends a call of a tool that does not settle in time. Shells and `tmux` have their own limits. */
export function withToolDeadlines(pi: ExtensionAPI): ExtensionAPI {
  return {
    ...pi,
    registerTool(definition) {
      const budget = ideToolTimeoutMs(definition.name);
      if (budget === undefined) {
        pi.registerTool(definition);
        return;
      }
      const execute: typeof definition.execute = async (id, input, signal, onUpdate, context) =>
        (await runWithToolDeadline(
          definition.name,
          targetOf(input) ?? context.cwd,
          budget,
          signal,
          definition.annotations?.readOnlyHint === false ? "unknown" : undefined,
          (limited) => definition.execute(id, input, limited, onUpdate, context),
        )) as Awaited<ReturnType<typeof definition.execute>>;
      // Pi reads some fields, such as the description, again later. Keep them as getters.
      const timed = Object.defineProperties({} as typeof definition, {
        ...Object.getOwnPropertyDescriptors(definition),
        execute: { value: execute, enumerable: true, configurable: true, writable: true },
      });
      pi.registerTool(timed);
    },
  };
}

function targetOf(input: unknown): string | undefined {
  return input !== null &&
    typeof input === "object" &&
    "path" in input &&
    typeof input.path === "string"
    ? input.path
    : undefined;
}
