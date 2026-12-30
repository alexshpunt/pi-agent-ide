/** The name of the tool that runs scripts. The script functions of the modules look for it. */
export const SCRIPT_TOOL = "codemode";

/**
 * What a model reads about `codemode` in an agent without Pi. An MCP server must answer with it
 * before the modules are loaded, so it is fixed text. Claude Code cuts it after 4,096 characters.
 */
export const SCRIPT_TOOL_DESCRIPTION = `Runs a JavaScript script that works with files, commands and language servers. It is the tool for reading, searching and changing files and for running commands. Do several steps in one script, and run independent steps at once with Promise.all.

The script is the body of an async function: use await, and return what you need. Filter large output in the script. text(value) adds more output, image(value) shows an image, store(key, value) and load(key) keep values between scripts. The sandbox has no require, process, fs, fetch or timers. These functions reach the outside:

read(source): the whole value of a file, a folder, a web page or another address, also over SSH. Text is a string, a folder an array of names, an image goes to image(), any other file is a Uint8Array.
  const source = await read("src/a.ts")
  const errors = await read("big.log", { filter: line => line.includes("ERROR"), map: (line, index) => \`\${index + 1}: \${line}\` })
  read("github:owner/repo/issues/12"), read("docs:terminal"), read("docs:ssh"), image(await read("shot.png"))

edit(path, text => newText): changes a file with your function.
  await edit("src/a.ts", text => text.replace("oldName", "newName"))
  await edit(["a.ts", "b.ts"], ([a, b]) => [newA, newB]) changes both files or none.

write(path, text): creates a file or replaces all of its text. After edit and write, the file is formatted, and new errors of its language server and linter come with the result.

bash(command, { cwd, stdin, timeoutSeconds, background, name }): runs a command in Bash. cwd can be a folder on another machine, such as ssh://build/home/me/app.
  const { output, exit_code } = await bash("rg -n timeout | head -20", { cwd: "src" })
  A command that fails does not throw: check exit_code. After timeoutSeconds, 60 by default, or with background: true, the command goes on in its terminal session, and exit_code is missing. Give a long command a larger timeoutSeconds.

powershell(command, { cwd, ... }): the same in Windows PowerShell, on a machine with a cwd such as ssh://machine/C:/app.

tmux(command): controls the terminal sessions of bash and returns text. Commands: send-keys, capture-pane, wait-for-text, wait-for-silence, wait-for-exit, kill-session, list-sessions, help.
  const { session } = await bash("npm run dev", { background: true })
  await tmux(\`wait-for-text -t \${session} -E 'ready|Error'\`)
  await tmux(\`send-keys -t \${session} C-c\`)
  Nothing wakes you when a background command ends. The next result tells you, or wait for it with wait-for-exit.

lsp(method, params): sends a Language Server Protocol request and returns its result. Servers and open documents are managed for you, positions start at 0, and uri can be a path.
  const change = await lsp("textDocument/rename", { textDocument: { uri: "src/a.ts" }, position: { line: 11, character: 16 }, newName: "total" })
  await edit(change)

Relative paths start in the folder of the chat. The first line of a script can set limits: // @options: {"max_output_tokens": 20000, "timeout_ms": 60000}. A script that throws keeps the changes that it already made.`;
