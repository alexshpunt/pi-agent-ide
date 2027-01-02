import type { HostTool } from "agent-ide-host";
import { scriptDeclarations } from "pi-agent-text-editor/api/codemode-script";

import { type NamedServer, serverLines } from "#src/mcp-servers/server-lines.ts";
import { sandboxDeclaration } from "./sandbox-declaration.build-time.ts";

/** The name of the tool that runs scripts. The script functions of the modules look for it. */
export const SCRIPT_TOOL = "codemode";

/** How the model learns what happens after a script. */
const LATER_NEWS = {
  /** Only results reach it. */
  results:
    "Nothing wakes you when something happens later, such as the end of a background command. The result of a later script tells it.",
  /** The program around the agent also gives it messages. */
  messages:
    "What happens later, such as the end of a background command, comes as a message, also after your turn, or in the result of a script.",
} as const;

/** The input of the tool. */
export const CODE_SCHEMA = {
  type: "object" as const,
  properties: {
    code: { type: "string", description: "The script: the body of an async function." },
  },
  required: ["code"],
  additionalProperties: false,
};

export type LaterNews = keyof typeof LATER_NEWS;

/** How a script changes its limits. */
const LIMITS = {
  usual:
    'The first line can change the limits, by default 10,000 tokens and no time limit: // @options: {"max_output_tokens": 20000, "timeout_ms": 60000}',
  /** Codex cuts the output itself, and it takes its own line away before it runs the script. */
  codex:
    'The output has 10,000 tokens. The first line can change this: // @exec: {"max_output_tokens": 20000}. A time limit has a line of its own, the first one or after it: // @options: {"timeout_ms": 60000}',
} as const;

export type ScriptLimits = keyof typeof LIMITS;

/** Claude Code cuts a longer description. */
const MAX_DESCRIPTION = 4096;

/**
 * What a model reads about `codemode` in an agent without Pi. `servers` are the MCP servers that
 * are on.
 */
export function scriptToolDescription(
  tools: readonly Pick<HostTool, "name" | "description" | "exposure">[],
  news: LaterNews,
  servers: readonly NamedServer[] = [],
  limits: ScriptLimits = "usual",
): string {
  const usual = descriptionWith(scriptDeclarations(tools), news, limits);
  // Two line ends stand before it.
  const lines = serverLines(servers, MAX_DESCRIPTION - usual.length - 2);
  return lines === ""
    ? usual
    : descriptionWith(`${scriptDeclarations(tools)}\n\n${lines}`, news, limits);
}

function descriptionWith(declarations: string, news: LaterNews, limits: ScriptLimits): string {
  return `Runs a JavaScript script in a sandbox with the functions below.

- The script is the body of an async function. You get back what it returns and what it gives to text(), image() and console.log(). exit() ends it early.
- No Node or browser APIs, such as require, process, fs, fetch or timers.
- Relative paths start in the folder of the chat.
- A script that throws keeps its changes to files, but not its store() values.
- ${LATER_NEWS[news]}
- ${LIMITS[limits]}

\`\`\`ts
${declarations}

${sandboxDeclaration}
\`\`\``;
}

/** What a model of Pi reads about the functions that this package adds to its `codemode`. */
export function scriptFunctionsSection(
  tools: readonly Pick<HostTool, "name" | "description" | "exposure">[],
): string {
  const declarations = scriptDeclarations(tools);
  if (declarations === "") return "";
  return `Scripts of \`codemode\` also have these global functions. Call them without \`tools.\`. Relative paths start in the folder of the session. A script that throws keeps the changes that it already made to files. ${LATER_NEWS.messages}

\`\`\`ts
${declarations}
\`\`\``;
}
