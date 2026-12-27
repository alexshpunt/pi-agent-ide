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
