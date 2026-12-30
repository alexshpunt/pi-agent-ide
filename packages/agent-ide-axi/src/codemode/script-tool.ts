/** The name of the tool that runs scripts. The script functions of the modules look for it. */
export const SCRIPT_TOOL = "codemode";

/**
 * What a model reads about `codemode` in an agent without Pi. An MCP server must answer with it
 * before the modules are loaded, so it is fixed text. Claude Code cuts it after 4,096 characters.
 */
export const SCRIPT_TOOL_DESCRIPTION = `Runs a JavaScript script that works with files, commands and language servers. Use it to read, search and change files and to run commands.

- The script is the body of an async function: await and return work. Only what you return or give to text() comes back, so filter large output in the script.
- Do several steps in one script, and run independent calls at once with Promise.all.
- The sandbox has no require, process, fs, fetch or timers. The functions below reach the outside. Relative paths start in the folder of the chat.
- A script that throws keeps the changes that it already made.
- The first line can set limits: // @options: {"max_output_tokens": 20000, "timeout_ms": 60000}

\`\`\`ts
/** The whole value: a file as text, a folder as names, a picture for image(), any other file as bytes. Also takes https://, ssh://, github:owner/repo/issues/12 and the guides docs:terminal and docs:ssh. */
declare function read(source: string): Promise<string | string[] | Image | Uint8Array>;
/** Goes through the lines of a large file. index starts at 0. */
declare function read(source: string, options: {
  filter?: (line: string, index: number) => boolean;
  map?: (line: string, index: number) => unknown;
}): Promise<unknown[]>;

/** Changes a file: your function gets the whole text and returns the new text. Resolves to false if nothing changed. */
declare function edit(path: string, change: (text: string) => string): Promise<boolean>;
/** Changes all of the files or none. */
declare function edit(paths: string[], change: (texts: string[]) => string[]): Promise<boolean>;
/** Applies a change that lsp returned. */
declare function edit(change: WorkspaceEdit): Promise<boolean>;
/** Creates a file or replaces all of its text. */
declare function write(path: string, text: string): Promise<void>;
// After the script, the changed files are formatted. The result shows their changed lines and new errors of the language server and the linter.

/** Runs a command in Bash. A command that fails does not throw: check exit_code. After timeoutSeconds, or at once with background, the command goes on in its session, and exit_code is missing. */
declare function bash(command: string, options?: {
  cwd?: string; // can be on another machine: ssh://build/home/me/app
  stdin?: string;
  timeoutSeconds?: number; // default 60
  background?: boolean;
  name?: string; // of the session
}): Promise<{ output: string; exit_code?: number; session: string }>;
/** The same in Windows PowerShell. cwd is required, such as ssh://machine/C:/app. */
declare function powershell(command: string, options: { cwd: string /* and the options of bash */ }): ReturnType<typeof bash>;
/** Controls the sessions: send-keys, capture-pane, wait-for-text, wait-for-silence, wait-for-exit, kill-session, list-sessions, help. Nothing wakes you when a background command ends: wait for it. */
declare function tmux(command: string): Promise<string>;

/** Sends a request of the Language Server Protocol. Servers and open documents are managed for you. Positions start at 0, and uri can be a path. */
declare function lsp(method: string, params: object): Promise<any>;

declare function text(value: unknown): void;
declare function image(picture: Image): void;
declare function store(key: string, value: unknown): void; // for later scripts
declare function load(key: string): any;
\`\`\`

\`\`\`js
const { session } = await bash("npm run dev", { background: true });
await tmux(\`wait-for-text -t \${session} -E 'ready|Error'\`);
const change = await lsp("textDocument/rename", { textDocument: { uri: "src/a.ts" }, position: { line: 11, character: 16 }, newName: "total" });
await edit(change);
\`\`\``;
