import {
  isGlobalCall,
  isToolCallAsFunction,
  prepareScript,
  toolRequestSource,
} from "#src/api/codemode-script.ts";
import { sandboxEditSource } from "./sandbox-source.build-time.ts";

const FUNCTIONS = ["edit", "write"] as const;

/**
 * Makes `edit(path, text => newText)` and `write(path, text)` available in a Codemode script that
 * calls them. Functions cannot leave the sandbox, so `edit` itself runs there.
 */
export function withEditFunction(script: string): string {
  return prepareScript(script, (nodes) => {
    const calls = nodes.filter((node) => node.type === "CallExpression");
    const called = FUNCTIONS.filter((name) =>
      calls.some((call) => isGlobalCall(call, name) || isToolCallAsFunction(call, name)),
    );
    if (called.length === 0) return undefined;
    return {
      setup: sandboxSetup(called),
      changes: called.flatMap((name) =>
        calls
          .filter((call) => isToolCallAsFunction(call, name))
          .map(({ callee: { start, end } }) => ({
            from: start,
            to: end,
            text: `globalThis.${name}`,
          })),
      ),
    };
  });
}

function sandboxSetup(names: readonly string[]): string {
  const source = JSON.stringify(`(${sandboxEditSource})`);
  const functions = names.join(",");
  return `(({${functions}})=>Object.assign(globalThis,{${functions}}))((0,eval)(${source})(${toolRequestSource("edit")}));`;
}
