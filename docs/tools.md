# Tools

Pi Agent IDE gives an agent six functions in Codemode scripts: `read`, `write`, `edit`, `bash`, `tmux` and `lsp`. With a Windows machine there is also `powershell`. They work in ordinary JavaScript: a call returns an ordinary value, and a call that fails throws.

```js
const files = (await bash("rg -l oldName src")).output.trim().split("\n");
await edit(files, (texts) => texts.map((text) => text.replaceAll("oldName", "newName")));
const { output, exit_code } = await bash("npm test");
if (exit_code !== 0) text(output);
```

A script shows only what it prints with `text()` or `image()`, or what it returns.

## read

`read(source)` returns the whole value of a source:

| Source                                      | Value                                         |
| ------------------------------------------- | --------------------------------------------- |
| Text file, web page or another text address | string, without a BOM and with `\n` line ends |
| Directory                                   | array of names                                |
| Image                                       | an image for `image()`                        |
| Any other file                              | `Uint8Array`                                  |

`read(source, { filter, map })` goes through the lines of a text or the names of a directory and returns an array. Both functions get `(element, index)`, and the index counts from 0 in the source:

```js
const errors = await read("big.log", {
  filter: (line) => line.includes("ERROR"),
  map: (line, index) => `${index + 1}: ${line}`,
});
```

A source that does not exist throws. A file over 32 MB throws too, but `filter` and `map` work with it if they use no variables of the script.

### Addresses

| Address                    | Source                                                                   |
| -------------------------- | ------------------------------------------------------------------------ |
| `src/app.ts`               | A file or a directory of this machine                                    |
| `ssh://target/path`        | A file or a directory of an [SSH target](./configuration.md#ssh-targets) |
| `https://…`                | A web page as Markdown, a text or an image                               |
| `web:ssh://target/https:…` | The same, but the target loads the page                                  |
| `docs:<id>`                | A guide of Pi Agent IDE or of another extension                          |
| `github:…`                 | Issues, pull requests and comments. `read("github:")` shows the forms    |
| `linear:…`                 | Issues, comments and documents. `read("linear:")` shows the forms        |

Other extensions can [add addresses](./extensions.md#texts-behind-addresses).

A web page is loaded with a direct request first. After an error or an empty page, the same call tries once more in Chrome or Chromium. The browser runs the JavaScript of the page without the process sandbox of Chromium, so read only pages that you trust. `/agent-ide-doctor` checks the browser.

## write and edit

- `write(path, text)` creates a file and its folders, or replaces all of its text.
- `edit(path, text => newText)` changes a file with a JavaScript function.
- `edit([a, b], ([a, b]) => [newA, newB])` changes several files together or not at all.
- `edit(workspaceEdit)` applies a `WorkspaceEdit` of a language server.

The text has `\n` line ends in the script. The file keeps its own line ends, its BOM and its permissions.

The agent gets one line for each file, such as `src/a.ts:12 saved, +1 -1`. After that it gets only new errors of linters and language servers, some seconds later. The user sees the complete diff.

If another program changes a file during an edit, the function runs again on the new text. A write never replaces a text that the edit did not read. If an answer from an SSH target gets lost, the edit does not run again, and the error says that the result is unknown.

[File hooks](./user-hooks.md) can refuse a read or an edit.

## bash and powershell

`bash(command, options)` runs a command in a terminal session and returns `{ output, exit_code, session }`. The options are `cwd`, `stdin`, `timeoutSeconds`, `background` and `name`. A `cwd` of the form `ssh://target/path` runs the command on that machine.

- `output` is the complete output with `\n` line ends. An output over 1 MiB throws, and the error gives the exit code and the path of the complete log.
- A command that still runs after `timeoutSeconds`, 60 by default, or with `background: true` has no `exit_code` yet and goes on in its session. Pi wakes the agent when it ends. `wake-on-text` of `tmux` also wakes it at each new line with a text.
- A nonzero exit code is a value. A command that cannot start throws.
- `stdin` is the text for the standard input of the complete command line. In PowerShell the text is also in `$input`.

On the local machine, `rg` and `ast-grep` work in these commands without an installed copy. After `/semantic-index`, the program of the selected engine works too.

## tmux

`tmux(command)` controls the terminal sessions and returns text. It takes one command of tmux as a string: `send-keys`, `capture-pane`, `kill-session` or `list-sessions`. `-t` can be missing when only one session runs.

Three commands are not in tmux:

- `wait-for-text TEXT` waits for exact text, or for a regular expression with `-E`, and returns the new output.
- `wait-for-silence SECONDS` waits until the output stops.
- `wait-for-exit` waits for the end of the command and returns its exit code.

```js
const { session } = await bash("npm run dev", { background: true });
text(await tmux(`wait-for-text -t ${session} -E 'ready|Error'`));
await tmux(`send-keys -t ${session} C-c`);
```

New output starts at the last `send-keys` or after the last text that a wait found. `-T SECONDS` sets the limit, 60 by default.

The function runs inside Pi and needs no tmux on the machine, so it also works for PowerShell and over SSH. Sessions survive a reload of the extensions. They end with Pi. `/terminals` shows them to the user.

## lsp

`lsp(method, params)` sends a standard request to the language server that owns `params.textDocument.uri` and returns its plain answer. The URI can also be a path. `workspace/symbol` asks every server of the project.

```js
const change = await lsp("textDocument/rename", {
  textDocument: { uri: "src/user.ts" },
  position: { line: 11, character: 16 },
  newName: "Account",
});
await edit(change);
```

Pi Agent IDE starts the server and opens and synchronizes the documents. A request at a position without a symbol fails and names the symbols nearby. If a file changed after the answer, `edit` writes nothing and says so.

clangd needs extra care, because clang stops to instantiate templates after a fatal error:

- Pi starts clangd with a user config that adds `-ferror-limit=0`, followed by the own `clangd/config.yaml` of the user.
- Before a rename, Pi opens up to 32 workspace files whose text contains the name. It finds them with `rg` on the machine that owns the files.
- After a fatal error in a file that the answer depends on, or with more files than the limit, a rename changes nothing and says why.
