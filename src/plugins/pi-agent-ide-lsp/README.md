# LSP plugin

This extension adds LSP diagnostics to normal filesystem reads and the `lsp` function for Codemode scripts.

## lsp(method, params)

`lsp` sends one standard LSP request and returns the server's plain answer:

```js
const references = await lsp("textDocument/references", {
  textDocument: { uri: "src/user.ts" },
  position: { line: 11, character: 9 },
  context: { includeDeclaration: true },
});
```

- `params.textDocument.uri` is a `file://` URI or a path, relative to the session directory. It selects the language server and the project. The extension starts the server and opens and synchronizes the document.
- `workspace/symbol` has no document, so every server of the project answers it.
- Lines and characters start at 0, as in the protocol.
- A request at a position without a symbol fails and names the symbols nearby. A failed request throws in the script.
- A `WorkspaceEdit` in an answer changes nothing by itself. Pass it to `edit` to apply it to all its files, for example the answer to `textDocument/rename`.

The answer is what the server knows. A server can cap a list, such as the 100 candidates of a gopls symbol query, and its index can lag behind the files. Only a rename has more checks: for C and C++ it fails when the server cannot see all places that use the name.

## Server lifecycle

A language server starts on the first request for a file it handles, such as post-edit diagnostics or an `lsp` request. Documents opened for diagnostics close when the check finishes, unless another request still uses them. Documents opened for an `lsp` request stay open for 90 seconds, because a TypeScript server unloads a project without open documents and would load it again for the next request. A session that sends no requests for 10 minutes releases its server, and the next request starts or reconnects it. Change the timeout with the `lsp.idle-timeout` IDE setting, in minutes.

Pi sessions on one machine share a local server when they use the same server, command, configured environment, project root, initialization options and settings. The first session starts a background host process that runs the server; later sessions connect to it. Each session still sees its own document text, versions and diagnostics. The host keeps a document open on the server for 5 seconds after the last session closes it, so a request right after another one does not make the server analyze the file again. The host stops the server `lsp.idle-timeout` minutes after the last session disconnects, so a new session in that window gets a server that has already indexed the project. rust-analyzer uses its own total instead: a session releases it after half of `lsp.rust-analyzer.idle-timeout` (5 minutes by default) and the host stops it after the other half.

Hosts of one machine coordinate through registration files in their socket directory and a short lock around slot decisions. At most `lsp.rust-analyzer.max-instances` rust-analyzers and `lsp.typescript.max-instances` TypeScript servers run at once across all sessions: a host that needs a slot asks the least recently used idle peer to stop, and waits up to 10 seconds when all are busy. For the diagnostics of an edit, a TypeScript host asks only a peer that was unused for `lsp.idle-timeout` and does not wait. A server counts as busy while a request is open or a session holds one of its documents. Every 5 seconds the host measures its server's resident memory with its child processes. Above `lsp.restart-above-memory` it stops the server, and below `lsp.low-memory-threshold` of available system memory the least recently used idle server of the machine stops; a TypeScript server is idle for this once it was unused for `lsp.idle-timeout`, other servers after 10 seconds. Before closing a session's connection the host sends it the reason, and the request that starts the server again reports it next to its result. All crates of one Cargo workspace share the server rooted at the workspace root. If a session cannot reach a shared server, it starts its own. Servers on SSH hosts are not shared; each session runs its own.

File watches that servers request cover only the project: patterns based on a parent directory see only files inside the project, and patterns based elsewhere are ignored. `.git` is not watched, and `node_modules` is watched only for packages added or removed.

## Text the server holds

Opening a file for a request publishes the text that is on disk at that moment, and a single request opens files several times: a diagnostics or coverage check opens the same file again after its symbols were read. While another session writes that file, the server's text therefore moves ahead of the text a position was read from, inside one request.

When the server replaces its text while it answers, the request fails with `SOURCE_CHANGED` and runs again on the current text. The answer to a rename carries the version of each file that the server used, and `edit` writes nothing when a file has changed since then.

## Failures

Missing files, unavailable servers and requests that the server does not support fail. They never fall back to text search. A request has a budget of 120 seconds, including the start of the server.

A server that reports loading the project through `experimental/serverStatus`, as rust-analyzer does for several seconds after it starts, answers from the part it has seen so far, often with nothing. `lsp` requests and diagnostics wait until it reports that loading finished, and a request answered during loading is sent once more afterwards. `diagnostics` shows the language server as pending while it waits. If loading exceeds the request budget, the request fails instead of returning an empty result. Servers shared between Pi sessions repeat the latest status to sessions that attach later.

Diagnostics are pulled (`textDocument/diagnostic`) from servers that support it, including servers such as pyright and basedpyright that register pull diagnostics after they start. A pull returns the server's complete report for the current text. Pushed reports can be interim: pyright can push an empty report for a version and the report with its errors seconds later. When a pull server asks for new pulls (`workspace/diagnostic/refresh`), diagnostics of the files being checked are pulled again once these requests pause for 750 ms, or after 3 s while they keep coming. A repeated pull of the same text sends the previous result id, so the server can answer that nothing changed.

A server that exits during startup, such as the rustup proxy when the `rust-analyzer` component is missing, fails the request at once with the exit code and the server's last error output. `lsp` and `diagnostics` show that message. The failure is not remembered: the next request starts the server again, so installing it takes effect without restarting Pi.

A server may cancel a request because a document changed while it worked (`ContentModified`) or because it dropped the request (`ServerCancelled`), as rust-analyzer does while several sessions edit. Such a request is sent again up to 5 times over about 1.5 seconds, unless the server says a retry will not help or the caller stops waiting. Only a request still cancelled after that fails with the server's message.
