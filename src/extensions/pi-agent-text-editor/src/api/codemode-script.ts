import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { parse, type AnyNode, type CallExpression } from "acorn";

const OPTIONS_LINE = /^\s*\/\/ @options:[^\n]*\n/u;

/** Text to put in place of a range of the script. */
export interface ScriptChange {
  readonly from: number;
  readonly to: number;
  readonly text: string;
}

/**
 * Changes a Codemode script before it runs. `prepare` gets the calls of the script and returns
 * code to run first, or undefined to leave the script as it is. That code goes in front of the
 * first line, to keep the line numbers of script errors.
 */
export function prepareScript(
  script: string,
  prepare: (
    calls: readonly CallExpression[],
  ) => { readonly setup: string; readonly changes: readonly ScriptChange[] } | undefined,
): string {
  const options = OPTIONS_LINE.exec(script)?.[0] ?? "";
  const body = script.slice(options.length);
  const prepared = prepare(callsOf(body));
  if (prepared === undefined) return script;
  let result = body;
  for (const { from, to, text } of prepared.changes.toSorted((a, b) => b.from - a.from))
    result = result.slice(0, from) + text + result.slice(to);
  return options + prepared.setup + result;
}

/** A call of the global function `name`. */
export function isGlobalCall({ callee }: CallExpression, name: string): boolean {
  return callee.type === "Identifier" && callee.name === name;
}

/**
 * A call `tools.name(...)` with the arguments of the global function. The arguments of a tool are
 * one object literal.
 */
export function isToolCallAsFunction(call: CallExpression, name: string): boolean {
  const { callee, arguments: arguments_ } = call;
  return (
    callee.type === "MemberExpression" &&
    callee.object.type === "Identifier" &&
    callee.object.name === "tools" &&
    callee.property.type === "Identifier" &&
    callee.property.name === name &&
    arguments_.length > 0 &&
    (arguments_.length > 1 || arguments_[0]?.type !== "ObjectExpression")
  );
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

/** The part of the extension API that declares a script function. */
interface PromptHost {
  getAllTools(): readonly Pick<ToolDefinition, "name" | "description" | "exposure">[];
  getActiveTools(): readonly string[];
  on(
    event: "before_agent_start",
    handler: (event: { systemPromptOptions: { sections: Record<string, string> } }) => void,
  ): void;
}

/**
 * Tells the model how to call a function that exists only in scripts. Codemode lists such a tool
 * by its name alone, and nobody guesses that an argument is a function.
 */
export function declareScriptFunction(pi: PromptHost, name: string): void {
  pi.on("before_agent_start", (event) => {
    const tool = pi.getAllTools().find((candidate) => candidate.name === name);
    const callable =
      tool !== undefined && tool.exposure !== "hidden" && pi.getActiveTools().includes("codemode");
    event.systemPromptOptions.sections[`ide_script_${name}`] = callable
      ? `In codemode scripts: ${tool.description}`
      : "";
  });
}
