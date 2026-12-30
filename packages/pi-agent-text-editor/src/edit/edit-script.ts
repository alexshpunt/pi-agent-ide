import { isToolReference, prepareScript, toolRequestSource } from "#src/api/codemode-script.ts";
import { sandboxEditSource } from "./sandbox-source.build-time.ts";

const FUNCTIONS = ["edit", "write"] as const;

/**
 * Makes `edit(path, text => newText)` and `write(path, text)` available in a Codemode script that
 * calls them. Functions cannot leave the sandbox, so `edit` itself runs there.
 */
export function withEditFunction(script: string): string {
  return prepareScript(script, (nodes) => {
    const called = FUNCTIONS.filter((name) =>
      nodes.some(
        (node) => isToolReference(node, name) || (node.type === "Identifier" && node.name === name),
      ),
    );
    if (called.length === 0) return undefined;
    return {
      setup: sandboxSetup(called),
      changes: called.flatMap((name) =>
        nodes
          .filter((node) => isToolReference(node, name))
          .map(({ start, end }) => ({ from: start, to: end, text: `globalThis.${name}` })),
      ),
    };
  });
}

function sandboxSetup(names: readonly string[]): string {
  const source = JSON.stringify(`(${sandboxEditSource})`);
  const functions = names.join(",");
  return `(({${functions}})=>Object.assign(globalThis,{${functions}}))((0,eval)(${source})(${toolRequestSource("edit")}));`;
}
