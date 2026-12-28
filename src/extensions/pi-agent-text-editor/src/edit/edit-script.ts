import type { CallExpression } from "acorn";

import {
  isGlobalCall,
  isToolCallAsFunction,
  prepareScript,
  type ScriptChange,
} from "#src/api/codemode-script.ts";
import { sandboxEditSource } from "./sandbox-source.build-time.ts";

const HELPER = "__edit";

/**
 * Makes `edit(path, text => newText)` available in a Codemode script that calls it. Functions
 * cannot leave the sandbox, so `edit` itself runs there.
 */
export function withEditFunction(script: string): string {
  return prepareScript(script, (nodes) => {
    const calls = nodes.filter((node) => node.type === "CallExpression");
    return calls.some((call) => isGlobalCall(call, "edit") || isToolCallAsFunction(call, "edit"))
      ? { setup: sandboxSetup(), changes: calls.flatMap(prepareCall) }
      : undefined;
  });
}

function sandboxSetup(): string {
  const source = JSON.stringify(`(${sandboxEditSource})`);
  return `globalThis.${HELPER}=(0,eval)(${source})(request=>tools.edit(request),note=>text(note));globalThis.edit=${HELPER}.edit;`;
}

/** Points `tools.edit` to the sandbox function and wraps the patterns of the replacements. */
function prepareCall(call: CallExpression): ScriptChange[] {
  const { callee, arguments: arguments_ } = call;
  if (isToolCallAsFunction(call, "edit"))
    return [{ from: callee.start, to: callee.end, text: `${HELPER}.edit` }];
  const pattern = arguments_[0];
  if (
    callee.type !== "MemberExpression" ||
    callee.computed ||
    callee.property.type !== "Identifier" ||
    (callee.property.name !== "replace" && callee.property.name !== "replaceAll") ||
    pattern === undefined ||
    pattern.type === "SpreadElement"
  )
    return [];
  return [
    {
      from: pattern.start,
      to: pattern.start,
      text: `${HELPER}.observe("${callee.property.name}",`,
    },
    { from: pattern.end, to: pattern.end, text: ")" },
  ];
}
