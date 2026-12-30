/** The name of the tool that runs scripts. The script functions of the modules look for it. */
export const SCRIPT_TOOL = "codemode";

/** How the model learns what happens after a script. */
const LATER_NEWS = {
  /** Only results reach it. */
  results: {
    errors: "come in this result or a later one",
    commands:
      "Nothing wakes you when a background command ends, but the result of a later script tells it.",
  },
  /** The program around the agent also gives it messages. */
  messages: {
    errors: "come in this result, in a later one or as a message",
    commands:
      "The end of a background command comes as a message, also after your turn, or in the result of a script.",
  },
} as const;

/**
 * What a model reads about `codemode` in an agent without Pi. An MCP server must answer with it
 * before the modules are loaded, so its text depends on nothing else. Claude Code cuts it after 4,096 characters.
 */
export function scriptToolDescription(news: keyof typeof LATER_NEWS): string {
  const { errors, commands } = LATER_NEWS[news];
  return `Runs a JavaScript script in a sandbox. The script reaches files, commands and language servers only through the functions below.

- The script is the body of an async function. You get back what it returns and what it gives to text(), image() and console.log(). exit() ends the script early.
- The sandbox is plain JavaScript without Node or browser APIs: no require, process, fs, fetch or timers.
- Relative paths start in the folder of the chat.
- A script that throws keeps the changes that it already made to files, but not its store() values.
- The first line can set limits: // @options: {"max_output_tokens": 20000, "timeout_ms": 60000}. The defaults are 10,000 tokens and no time limit. Longer output is cut, and a file gets all of it.

\`\`\`ts
/** A file as text, a folder as names, a picture for image(), any other file as bytes. With filter or map: an array made from the lines of a file, for large files. Also takes https://, ssh://, github:owner/repo/issues/12 and the guides docs:terminal and docs:ssh. */
declare function read(source: string, options?: {
  filter?: (line: string, index: number) => boolean; // index starts at 0
  map?: (line: string, index: number) => unknown;
}): Promise<any>;

/** Changes a file: your function gets the whole text and returns the new text. A list of paths gives and takes a list of texts, and all of the files change or none. Resolves to false if nothing changed. edit(change) applies a WorkspaceEdit that lsp returned. */
declare function edit<T extends string | string[]>(path: T, change: (text: T) => T): Promise<boolean>;
/** Creates a file or replaces all of its text. Resolves to false if nothing changed. */
declare function write(path: string, text: string): Promise<boolean>;
// After the script, the formatter of the project runs on the changed files. The result shows one line for each changed file, such as src/a.ts:12 saved, +1 -1. New errors of the language server and the linter ${errors}.

/** Runs a command in Bash. A command that fails does not throw. A command that still runs after timeoutSeconds, or after up to 2 seconds with background, goes on in its session, and exit_code is missing. */
declare function bash(command: string, options?: {
  cwd?: string; // can be on another machine: ssh://build/home/me/app
  stdin?: string;
  timeoutSeconds?: number; // default 60
  background?: boolean;
  name?: string; // of the session
}): Promise<{ output: string; exit_code?: number; session: string }>;
/** The same in Windows PowerShell. cwd is required, such as ssh://machine/C:/app. */
declare function powershell(command: string, options: { cwd: string /* and the options of bash */ }): ReturnType<typeof bash>;
/** Controls the sessions: send-keys, capture-pane, wait-for-text, wait-for-silence, wait-for-exit, kill-session, list-sessions, help. ${commands} */
declare function tmux(command: string): Promise<string>;

/** Sends a request of the Language Server Protocol. Servers and open documents are managed for you. Positions start at 0, and uri can be a path. */
declare function lsp(method: string, params: object): Promise<any>;

declare function text(value: unknown): void;
declare function image(picture: unknown): void; // a picture from read(), or a data URL
declare function store(key: string, value: unknown): void; // across calls; undefined deletes the key; limits: 262,144 characters of JSON for a value, 1,048,576 for all values
declare function load(key: string): any;
\`\`\`

\`\`\`js
const { session } = await bash("npm run dev", { background: true });
await tmux(\`wait-for-text -t \${session} -E 'ready|Error'\`);
\`\`\``;
}
