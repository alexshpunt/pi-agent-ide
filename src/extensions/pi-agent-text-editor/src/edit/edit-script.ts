import { parse, type AnyNode, type CallExpression } from "acorn";

import { sandboxEditSource } from "./sandbox-source.build-time.ts";

const OPTIONS_LINE = /^\s*\/\/ @options:[^\n]*\n/u;
const HELPER = "__edit";

/**
 * Makes `edit(path, text => newText)` available in a Codemode script that calls it. Functions
 * cannot leave the sandbox, so `edit` itself runs there. The code goes in front of the first line
 * to keep the line numbers of script errors.
 */
export function withEditFunction(script: string): string {
  const options = OPTIONS_LINE.exec(script)?.[0] ?? "";
  const body = script.slice(options.length);
  const calls = callsOf(body);
  if (!calls.some(isEditCall)) return script;
  return options + sandboxSetup() + prepareCalls(body, calls);
}

function sandboxSetup(): string {
  const source = JSON.stringify(`(${sandboxEditSource})`);
  return `globalThis.${HELPER}=(0,eval)(${source})(request=>tools.edit(request),note=>text(note));globalThis.edit=${HELPER}.edit;`;
}

/** `edit(path, change)`, also when a script writes it as a call of the tool. */
function isEditCall({ callee, arguments: { length } }: CallExpression): boolean {
  return (callee.type === "Identifier" && callee.name === "edit") || isToolCall(callee, length);
}

function isToolCall(callee: CallExpression["callee"], argumentCount: number): boolean {
  return (
    argumentCount === 2 &&
    callee.type === "MemberExpression" &&
    callee.object.type === "Identifier" &&
    callee.object.name === "tools" &&
    callee.property.type === "Identifier" &&
    callee.property.name === "edit"
  );
}

/** Points `tools.edit` to the sandbox function and wraps the patterns of the replacements. */
function prepareCalls(body: string, calls: readonly CallExpression[]): string {
  const edits = calls.flatMap(({ callee, arguments: arguments_ }) => {
    if (isToolCall(callee, arguments_.length))
      return [{ from: callee.start, to: callee.end, text: "edit" }];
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
  });

  let result = body;
  for (const { from, to, text } of edits.toSorted((left, right) => right.from - left.from))
    result = result.slice(0, from) + text + result.slice(to);
  return result;
}

/** All calls of a script. A script that does not parse has none: running it reports the error. */
function callsOf(body: string): CallExpression[] {
  let program: AnyNode;
  try {
    program = parse(body, {
      ecmaVersion: "latest",
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
    });
  } catch {
    return [];
  }
  const calls: CallExpression[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (value === null || typeof value !== "object" || value instanceof RegExp) return;
    if ("type" in value && value.type === "CallExpression") calls.push(value as CallExpression);
    Object.values(value).forEach(visit);
  };
  visit(program);
  return calls;
}
