import type { HostTool } from "agent-ide-host";
import { scriptDeclarations } from "pi-agent-text-editor/api/codemode-script";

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

export type LaterNews = keyof typeof LATER_NEWS;

/**
 * What a model reads about `codemode` in an agent without Pi. Claude Code cuts it after 4,096
 * characters.
 */
export function scriptToolDescription(
  tools: readonly Pick<HostTool, "name" | "description" | "exposure">[],
  news: LaterNews,
): string {
  return `Runs a JavaScript script in a sandbox. The script reaches files, commands and language servers only through the functions below.

- The script is the body of an async function. You get back what it returns and what it gives to text(), image() and console.log(). exit() ends the script early.
- The sandbox is plain JavaScript without Node or browser APIs: no require, process, fs, fetch or timers.
- Relative paths start in the folder of the chat.
- A script that throws keeps the changes that it already made to files, but not its store() values.
- ${LATER_NEWS[news]}
- The first line can set limits: // @options: {"max_output_tokens": 20000, "timeout_ms": 60000}. The defaults are 10,000 tokens and no time limit. Longer output is cut, and a file gets all of it.

\`\`\`ts
${scriptDeclarations(tools)}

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
