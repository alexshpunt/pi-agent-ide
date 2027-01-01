# Symbols and problems: without outline and diagnostics

Status: **Decided** on 2026-12-27. Nothing here is implemented.

## Decision

`outline` and `diagnostics` go away.

```js
// The symbols of a file, when its language has a server
await lsp("textDocument/documentSymbol", { textDocument: { uri: "src/api.ts" } });
// All problems of a project
await bash("npx tsc --noEmit");
```

- Without a language server, the agent uses `ast-grep`, `rg` or `read` with JavaScript.
- New problems still come to the agent after each edit. This decision does not change that.

## Why

- Agents rarely use them: 260 calls of `outline` and 270 calls of `diagnostics` in 7 days, against 39,500 calls of `read`.
- 29 of 176 direct answers of `diagnostics` contained `pending`. A command of the project ends when its result is complete.

## What we lose

- A list with signatures for each language that our parser knows, without a language server.
- A quick check of one file that the agent did not change.

## Measured

Three models wrote scripts, three times for each task. Each script ran once, and the model had not seen the file. The replacements used `ast-grep` 0.51.4.

| Task                                             | `bash` and `read` only | With `lsp` | With `outline` |
| ------------------------------------------------ | ---------------------- | ---------- | -------------- |
| Names of the top-level functions and classes     | 8 of 9                 | 9 of 9     | 9 of 9         |
| Complete code of one method                      | 8 of 9                 | 8 of 9     | 9 of 9         |
| Methods and parameters of a Python class         | 9 of 9                 | not run    | not run        |
| Type errors of one file                          | 8 of 9                 | not run    | not run        |
| Is this file clean, while another file is broken | 9 of 9                 | not run    | not run        |

- `outline` had no failures, so it is a little safer. We accept the difference, because agents rarely need it.
- The answers of `lsp` and `outline` were prepared data in the shape of `DocumentSymbol`, not the answers of a real server.
- With `ast-grep` 0.42.1, one more script without a tool and one more script with `lsp` failed or gave nothing.
- A file with `export default class extends Store` was harder. Without a tool, only 3 of 9 lists were correct, because a regular expression took `extends` as a name.
- One script for type errors gave an empty result without an error: `tsc` got a file name in a project with `tsconfig.json` and refused it, and the script did not check the exit code.

## Find, then change

Three tools work together in one script: `bash` finds with `rg` or `ast-grep`, `lsp` knows what a name means, and `edit` writes. Page 19 of the [diagram](edit/edit.drawio) has the scripts. All of them ran in this branch on 2026-12-28.

| Task                                     | Way                                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------------------------ |
| A unique word in many files              | `rg -l`, then `edit` in a loop                                                       |
| All calls of one form                    | `ast-grep run -p ... -r ... -U`                                                      |
| Rename a symbol                          | `edit(await lsp("textDocument/rename", ...))`                                        |
| Rename all methods `get...` of one class | A loop: `documentSymbol`, `rename`, `edit`, until no such method is left             |
| Change all uses of a function            | `textDocument/references`, then `edit({ changes: { [uri]: [{ range, newText }] } })` |

- `edit` accepts the standard `WorkspaceEdit`, so a script can also write the ranges itself.
- References and rename also find `import { log as write }`. A search for text misses it.
- `ast-grep` counts an emoji as one character. LSP and JavaScript count two. After an emoji in the same line, its `column` is wrong for `edit`.
- `ast-grep -U` does not change a call inside another changed call.

Three models did four such tasks, one run each: calls, methods, references, and a new first statement in each exported function.

| Project  | New tools | `develop` |
| -------- | --------- | --------- |
| 7 files  | 12 of 12  | 12 of 12  |
| 67 files | 10 of 12  | 9 of 12   |

- With the new tools, Haiku forgot one of three methods, and missed the calls under another name.
- In most tasks the models used a regular expression in `edit`, not `lsp`. No model used `ast-grep`.
- In `develop`, the language server had no free slot in at least one run. The difference between 10 and 9 is too small for a conclusion.
