import type { ToolCallEvent, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { parse, type AnyNode, type CallExpression } from "acorn";

import { sandboxFunctionSource } from "./sandbox-function-source.build-time.ts";

export type { ScriptReply } from "./sandbox-function.ts";

const OPTIONS_LINE = /^\s*\/\/ @options:[^\n]*\n/u;

/** Text to put in place of a range of the script. */
export interface ScriptChange {
  readonly from: number;
  readonly to: number;
  readonly text: string;
}

/**
 * Changes a Codemode script before it runs. `prepare` gets the syntax nodes of the script and returns
 * code to run first, or undefined to leave the script as it is. That code goes in front of the
 * first line, to keep the line numbers of script errors.
 */
export function prepareScript(
  script: string,
  prepare: (
    nodes: readonly AnyNode[],
  ) => { readonly setup: string; readonly changes: readonly ScriptChange[] } | undefined,
): string {
  const options = OPTIONS_LINE.exec(script)?.[0] ?? "";
  const body = script.slice(options.length);
  const prepared = prepare(nodesOf(body));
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
  const { arguments: arguments_ } = call;
  return (
    isToolReference(call.callee, name) &&
    arguments_.length > 0 &&
    (arguments_.length > 1 || arguments_[0]?.type !== "ObjectExpression")
  );
}

/** `tools.name` or `tools["name"]`. */
function isToolReference(node: AnyNode, name: string): boolean {
  if (node.type !== "MemberExpression") return false;
  const { object, property, computed } = node;
  if (object.type !== "Identifier" || object.name !== "tools") return false;
  return computed
    ? property.type === "Literal" && property.value === name
    : property.type === "Identifier" && property.name === name;
}

/** All nodes of a script. A script that does not parse has none: running it reports the error. */
function nodesOf(body: string): AnyNode[] {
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
  const nodes: AnyNode[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (value === null || typeof value !== "object" || value instanceof RegExp) return;
    if ("type" in value) nodes.push(value as AnyNode);
    Object.values(value).forEach(visit);
  };
  visit(program);
  return nodes;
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

/** The part of the extension API that adds a script function. */
interface ScriptHost extends PromptHost {
  on(
    event: "before_agent_start",
    handler: (event: { systemPromptOptions: { sections: Record<string, string> } }) => void,
  ): void;
  on(event: "tool_call", handler: (event: ToolCallEvent) => void): void;
}

/**
 * Gives scripts the global function `name`, which calls the tool `name` and throws when the call
 * failed. The tool answers with a `ScriptReply`. `inputSource` is the source text of a function
 * that turns the arguments of the script function into the input of the tool. It runs in the
 * sandbox, so it must be self-contained.
 */
export function registerScriptFunction(pi: ScriptHost, name: string, inputSource: string): void {
  const source = JSON.stringify(`(${sandboxFunctionSource})`);
  const input = JSON.stringify(`(${inputSource})`);
  installScriptFunction(
    pi,
    name,
    `(0,eval)(${source})("${name}",${toolRequestSource(name)},(0,eval)(${input}))`,
  );
}

/**
 * Source text of a function that sends a request to the tool `name` and returns its reply. When
 * another extension changes the result of a tool, Pi gives scripts the text of the result and drops
 * the reply. The script must not take this text for its value.
 */
export function toolRequestSource(name: string): string {
  const lost = JSON.stringify(
    `Another extension changed the result of ${name}, so its value is lost. The call itself ended. Its result:\n`,
  );
  return `(async request=>{const reply=await tools.${name}(request);return typeof reply==="string"?{failed:${lost}+reply}:reply})`;
}

/**
 * Gives scripts the global function `name` and tells the model about it. `expression` is the code
 * that creates the function in the sandbox. With `keepTool`, `tools.name({ ... })` still calls the
 * tool itself.
 */
export function installScriptFunction(
  pi: ScriptHost,
  name: string,
  expression: string,
  { keepTool = false }: { readonly keepTool?: boolean } = {},
): void {
  declareScriptFunction(pi, name);
  const setup = `globalThis.${name}=${expression};`;
  pi.on("tool_call", (event) => {
    if (event.toolName !== "codemode" || typeof event.input.code !== "string") return;
    if (!pi.getAllTools().some((tool) => tool.name === name && tool.exposure !== "hidden")) return;
    event.input.code = prepareScript(event.input.code, (nodes) => {
      const references = keepTool
        ? nodes.flatMap((node) =>
            node.type === "CallExpression" && isToolCallAsFunction(node, name) ? [node.callee] : [],
          )
        : nodes.filter((node) => isToolReference(node, name));
      // Without a call, as in `commands.map(bash)`, the name is a reference too.
      if (
        references.length === 0 &&
        !nodes.some((node) => node.type === "Identifier" && node.name === name)
      )
        return undefined;
      return {
        setup,
        // A script can have its own function with this name around the reference.
        changes: references.map(({ start, end }) => ({
          from: start,
          to: end,
          text: `globalThis.${name}`,
        })),
      };
    });
  });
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
