import { parse, type AnyNode } from "acorn";
import type { Host, HostTool } from "agent-ide-host";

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

/** `tools.name` or `tools["name"]`. */
export function isToolReference(node: AnyNode, name: string): boolean {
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

/** The part of the host that adds a script function. */
type ScriptHost = Pick<Host, "on" | "getAllTools">;

/**
 * Gives scripts the global function `name`, which calls the tool `name` and throws when the call
 * failed. The tool answers with a `ScriptReply`. `inputSource` is the source text of a function
 * that turns the arguments of the script function into the input of the tool. It runs in the
 * sandbox, so it must be self-contained.
 */
export function registerScriptFunction(host: ScriptHost, name: string, inputSource: string): void {
  const source = JSON.stringify(`(${sandboxFunctionSource})`);
  const input = JSON.stringify(`(${inputSource})`);
  installScriptFunction(
    host,
    name,
    `(0,eval)(${source})(${toolRequestSource(name)},(0,eval)(${input}))`,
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
 * Gives scripts the global function `name`. `expression` is the code that creates the function in the
 * sandbox. The model learns about it from `scriptDeclarations`.
 */
export function installScriptFunction(host: ScriptHost, name: string, expression: string): void {
  const setup = `globalThis.${name}=${expression};`;
  host.on("tool_call", (event) => {
    if (event.toolName !== "codemode" || typeof event.input.code !== "string") return;
    if (!host.getAllTools().some((tool) => tool.name === name && tool.exposure !== "hidden"))
      return;
    event.input.code = prepareScript(event.input.code, (nodes) => {
      const references = nodes.filter((node) => isToolReference(node, name));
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
 * The script functions that are there, as TypeScript for the model. The description of such a tool
 * is the declaration of its function, so this needs no list of names. Tools can share a paragraph,
 * and it comes once.
 */
export function scriptDeclarations(
  tools: readonly Pick<HostTool, "name" | "description" | "exposure">[],
): string {
  const paragraphs = tools
    .filter(
      ({ name, description, exposure }) =>
        exposure !== "hidden" && description.includes(`declare function ${name}(`),
    )
    .flatMap(({ description }) => description.split("\n\n"));
  return [...new Set(paragraphs)].join("\n\n");
}
