# Changelog

## Unreleased

### Added

- `read(source)` in Codemode scripts returns the whole value: a string for text, an array of names for a folder, an image for `image()` and a `Uint8Array` for any other file. `read(source, { filter, map })` goes through the lines of a file, also of several million lines. A source that cannot be read throws.
- `edit(path, text => newText)` in Codemode scripts changes a file with a JavaScript function. A list of paths changes all its files or none, and `edit(change)` applies the `WorkspaceEdit` of a language server. It changes only files that exist. If the function throws, or if a file cannot be saved, no file changes.
- `write(path, text)` in Codemode scripts creates a file with its folders, or replaces all of its text. It refuses if the file changed after the agent read it.
- In Codemode scripts, `edit` and `write` work with addresses such as `task://ID/description` and `memory://catalog/name`. `write` returns the address of what it created, for example of a new task.
- In Codemode scripts, `read`, `edit` and `write` work with the texts of GitHub: `github:owner/repo/issues/12`, its `/title` and `/comments`, and the same for pull requests. `github:owner/repo?query=words` returns the texts of all issues and pull requests with the words. It uses the GitHub CLI `gh` and its login.
- The same works with the texts of Linear: `linear:ABC-1`, its `/title` and `/comments`, and `linear:document/ID`. `linear:?query=words` returns all issues and comments with the words. It uses the program `linear-axi` 0.4.2 and its login. The separate package `pi-agent-linear` and its tools are gone: every other action is a command of `linear-axi`.
- `task://?query=words` with tasks in Linear returns only tasks that contain all words, with their complete descriptions. Tasks in Linear need the program `linear-axi`.
- The separate package `pi-web-search` with `web_search`, `image_search`, `wait_for_web_searches` and `websearch:` is gone. The program `websearch-axi` searches the web and pictures in place of it, with the same key in `websearch.json`.
- The separate package `pi-agent-herdr` with `herdr:`, `replicate`, `subagent`, `tame`, `park`, `restore` and `wait_for_agents` is gone. The program `hc` does this work. After a compaction, the agent still gets the list of the agents that it started.
- Extensions can give scripts their own addresses with `registerSource` from `pi-agent-ide/api/source`. A source can also name a local file for an address. `filter` and `map` then work on a text of any size.
- `memory://?query=words` and `task://?query=words` return the complete texts that contain the words. Each line starts with its address. `memory://*` returns all records.
- The program `memory-axi` searches, reads, writes, renames and deletes memory records from any shell. It is in `PATH` for the commands of Pi, and a global install gives it to other agents.
- `lsp(method, params)` in Codemode scripts sends any standard request to the language server of a file, for example `textDocument/references`, `textDocument/rename` or `textDocument/codeAction`, and returns its answer. The server and the open documents are managed for you.
- `tmux(command)` in Codemode scripts controls the sessions that `bash` and `powershell` started, with the commands of tmux: `send-keys`, `capture-pane`, `kill-session` and `list-sessions`. `wait-for-text`, `wait-for-silence` and `wait-for-exit` wait for a program without a loop or `sleep`. It needs no tmux on the machine and also works over SSH and in PowerShell.
- `bash` and `powershell` take `stdin`, a text for the standard input of the command.
- `rg` and `ast-grep` work in local commands without an installed copy.
- Pi Agent IDE installs the programs that agents expect and that the machine does not have: `jq`, `ffmpeg` with `ffprobe`, the PDF commands `pdftotext`, `pdftoppm` and `pdfinfo`, and Python with Pillow. This happens in the background after the first start and needs no administrator rights. The programs of the machine have priority. The download has up to 212 MB. To turn it off, disable the module `ide.programs`.
- The program `agent-browser` controls a browser from `bash`. It uses the installed Chrome.
- On Windows and in WSL, the program `desktop-axi` controls the windows of Windows programs from `bash`: an agent reads a window as text, clicks, types and takes screenshots. It takes the place of the separate extension for computer use.

### Changed

- In Codemode scripts, `bash(command, options)` returns `{ output, exit_code, session }` with the complete output. A command that cannot start and an output over 1 MiB throw. Before, the script got `null` or a shortened output. The fields `truncated`, `full_output_path` and `wall_time_seconds` are gone.
- `session` of a command is now a number, or the name that you gave. A new command can take the name of a command that ended.
- `remote_bash` and `remote_powershell` are gone. `bash` runs on Linux and macOS machines and `powershell` on Windows machines, local or over SSH.
- `bash` and `powershell` no longer take `cols` and `rows`.
- The model uses the IDE tools only from Codemode scripts, and Pi Agent IDE turns Codemode on. The tools of other extensions stay direct.
- After `edit` and `write` in a Codemode script, the agent gets one line for each file, such as `src/a.ts:12 saved, +1 -1`. The user still sees the diff.
- After an edit, the agent gets the text of each error that it has not seen yet. Before, it got only counts, also for warnings and hints, and a message when no language server was free. The user still sees the counts of all severities.
- The system prompt is shorter. The model is no longer told to read a guide before it uses a feature. Guides no longer come with the result of a tool. The agent can still read them at `docs:`.
- Errors of `task://` and `memory://` name the problem and the next step. Before, the agent often got only a code.

### Removed

- `search`, `file_search`, `ast_search` and `outline`. Use `rg` and `ast-grep` in `bash`, and `lsp` for symbols.
- `replace`, `insert`, `delete`, `copy`, `move` and `undo`. Use `edit` and `write` for text, and commands such as `rm`, `cp`, `mv` and `scp` for files. Anchors and result ids are gone with them.
- `diff`, `stage` and `unstage`. Use `git` in `bash`.
- `debug` and the debugger adapters. Console debuggers such as `pdb`, `gdb` and `node inspect` work in a terminal with `tmux`.
- `diagnostics`. New errors come after each edit, and `lsp` or the command of the linter checks a file at any time.
- `semantic_search`. After `/semantic-index`, the program of the selected engine works in `bash`.
- The parameters `offset`, `limit` and `views` of `read`, the `raw:` and `temp:` addresses, the `jq` filters and the text of PDF files. `read` returns the complete value, and a script selects from it.
- The hooks before and after a delete, because they cannot see commands such as `rm`. The confirmation of a deletion, its setting for YOLO and `deletion.json` are gone with them.
- The settings `search.json` and `text-editor.json`. Old files are ignored.
- The extension APIs `search`, `standalone` and `code-view`, and anchors in `pi-agent-ide/api/text`.
- The `shell:` addresses. Use `tmux` instead. Images and frame sequences of a terminal are gone with them.
- `lsp_search`. Use `lsp` instead. Its answers are the plain answers of the server: they have no selection ids for edits, no overload selectors, and no notes about C and C++ references that clangd can miss. A C or C++ rename still fails when clangd cannot see all uses of the name.
- Pi Agent IDE no longer wraps the response stream of the model provider. The wrapper stopped a direct edit call early when its line anchor was outdated. Such a call is now refused when it runs, and it still changes nothing. The module `editor.stale-anchor` is gone; settings that name it in `disabled` stay valid.

### Fixed

- The model no longer hears of the `powershell` tool of Pi on a machine without Windows.
- After an edit over SSH, the agent gets the new errors of the file.
- An edit of a file that `oxfmt` ignores is no longer reported as failed formatting.
- An edit is no longer applied twice when an SSH target saved the file but its answer got lost.
- A new file is no longer refused as changed when the system gave it the inode of a file that the agent read before.
- An edit of a file that a later command of the same script removes is no longer reported as a failure.
- The output of `bash` and `powershell` no longer has a CR at the end of each line.
- `git`, `gh` and `systemctl` no longer start a pager in commands on another machine. A long output could wait there for a key.

## 1.2.1 — 2026-12-25

### Fixed

- Debugging a Python program with the native `debugpy` backend no longer takes the terminal away from Pi. On Linux and WSL, the first key pressed after the program started sent Pi to the background, and after `fg` Enter no longer submitted prompts. When Pi was started directly by the terminal, it exited.
- An update of Pi Agent IDE while Pi is running no longer makes extensions that use it, such as Computer Use, disappear after `/reload`. This works for updates from this version on. After the update to this version, restart Pi: with only `/reload`, these extensions can still be missing. If an update needs a restart, Pi Agent IDE now says so after `/reload`.
- When a debug session fails to start, for example because the program did not reach a breakpoint in time, the program no longer keeps running in the background. This happened with `lldb-dap` on Linux.

## 1.2.0 — 2026-12-25

### Changed behavior to check when you update

- A `file_search` glob that contains `/` now counts from `path`. With `path: "src"`, write `*.ts`: `src/*.ts` no longer matches. `include` and `exclude` globs of `ast_search` and `lsp_search` follow the same rule.
- At most 4 TypeScript language servers (TypeScript, JavaScript and Vue) and 2 rust-analyzer servers now run at once on a machine, counted across all Pi sessions. Change the limits with `lsp.typescript.max-instances` and `lsp.rust-analyzer.max-instances`; `0` means no limit.
- When a language server limit is reached and all of those servers are busy, `lsp_search` and rename wait up to 10 seconds and then fail, naming the busy projects. An edit that needs one more server is not checked: instead of diagnostics, the agent gets a message that names the setting.
- Language servers now stop sooner. An idle server is released after 1.5 minutes instead of 10 (`lsp.idle-timeout`), and a server that sessions share can stay for the same time again. rust-analyzer stops after 5 idle minutes (`lsp.rust-analyzer.idle-timeout`).
- Language servers can now stop to save memory. Idle ones stop when the machine has less than 3 GB of memory available (`lsp.low-memory-threshold`, not on macOS), and a server that uses more than 8 GB stops and starts again with the next request (`lsp.restart-above-memory`). `0` turns either limit off. A TypeScript server does not count as idle until `lsp.idle-timeout` has passed since its last request.
- All crates of one Cargo workspace now share one rust-analyzer, started at the workspace root.
- The built-in TypeScript and Vue language servers use less CPU and memory. They no longer install type definitions on their own, which ran `npm install` for every new server, and they run one `tsserver` instead of two. In a JavaScript project without `@types` packages, a symbol of an external package now resolves to what the project has installed.
- A `typescript-language-server` entry of your own in `lsp-servers.json` does not get these two options. To get the same result, add `disableAutomaticTypingAcquisition: true` and `tsserver.useSyntaxServer: "never"` to its `initializationOptions`.

### Added

- Extension authors can observe successful reads with `connectAfterReadHook` from `pi-agent-ide/api/hooks`.
- Extension authors can write diagnostics to the log with `logDiagnostic` from `pi-agent-ide/api/diagnostic-log`.
- Resource plugins can say why a failure happened: `metadata.providerReason` on a `ResourceError` is shown with its code.
- Content converters can now handle audio and video from the web, and a file from its path without loading it into memory (`tryConvertFile`), also on an SSH target (`tryConvertRemoteFile`). For this, Read now downloads up to 32 MiB of an `audio/*` or `video/*` web response instead of at most 4 KiB, also when no converter takes it; you then see the same preview as before.

### Changed

- A change to `extensions.json` that you make outside `/agent-ide-settings` now reaches a running Pi. Settings that can apply live take effect, and the status line reports the ones that wait for a reload.
- The agent now gets the list of its running processes again after a reload or a resume, not only after compaction. For terminals it includes the elapsed time, the exit code and the last lines of output.
- Stopping a background terminal from the process panel now keeps the session, so its output stays readable. The agent is told that you stopped it.
- Reading and editing files on SSH targets is faster: one helper process on the target now serves many operations.
- Paged reads of large files are faster.
- Pi Agent IDE uses less memory: code parsers load on first use, the overview of a very large file is built in a separate process, and finished terminals no longer keep their scrollback.
- When a module cannot load because a package is missing, the problem report names the package and suggests reinstalling Pi Agent IDE.
- Doctor installs Delve 1.27.2 for Go debugging. The earlier 1.25.2 does not work with Go 1.26.

### Fixed

- Errors and debug output no longer draw over the interactive TUI, for example when a language server cannot start. While the TUI is on the screen, everything written to the console or stderr by Pi Agent IDE, other extensions or Pi itself, including Node warnings and worker output, goes to `pi-agent-ide/console.log` in the Pi agent folder instead. The log and its one previous copy stay under 1 MiB each, and `/agent-ide-doctor` shows its path. Print, JSON and RPC modes keep their output.
- `lsp_search` over a TypeScript folder with many files outside every `tsconfig.json` no longer spends its time limit asking the language server about each of them. A query that still runs out of time returns what it found, is marked incomplete and names what it did not search. If a local TypeScript project was still loading then, its files stay open for 90 s, so the same query run again within that time goes on from there.
- A `file_search` with a `/` in the glob found nothing when `path` lay outside the session folder, and missed files outside it when `path` was a parent. A text pattern could also match the folder names above `path`. Globs with `/` and text patterns now match local paths relative to `path`, and `.git` is skipped outside the session folder too. `include` and `exclude` globs with `/` had the same fault in `ast_search` and `lsp_search`.
- A missing or unreadable `path` is now named. `ast_search` no longer reports a missing folder as no matches, `search` no longer fails a whole path list because of one entry, and `file_search` no longer ends with `Result adapter returned data outside its public schema`. A search that could read none of the given paths fails. One that could not read some of them returns the rest, names the others and is marked incomplete, so it offers no `all` anchor. `ast_search` now also names a file or folder it cannot read below a searched folder.
- `lsp_search` with a folder outside the session folder as `path` failed with `No language server project for this source`. It now searches the project that the folder is in, also when `path` is relative. A folder that only holds several projects, with no project file of its own, is still refused.
- When a resource page was too large for the output limit, its continuation skipped the part that was cut off. Read now saves the page and says how to read that part.
- A failed debugger request now shows the reason that the debug adapter gave.
- In RPC mode, which GUI clients use, problem reports now arrive as error notifications. Before, they showed nothing.

## 1.1.0 — 2026-11-24

### Added

- Problem reports. When Pi Agent IDE hits an internal error, a panel above the editor names the problem and offers **Open issue** (a prefilled GitHub issue), **Copy report**, **Don't show again** and **Close**. Nothing is sent automatically. A built-in module that fails to register is reported and switched off, the modules that depend on it are skipped, and the rest still load. A component that throws while drawing shows a one-line notice instead of ending Pi. If Pi crashed inside the IDE, the crash is offered once at the next start. The **Problem reports** setting turns this off (on by default). `/agent-ide-problem open|copy|close|off` works outside fullscreen mode, where panel buttons take no clicks.
- Native Windows SSH targets now support `lsp_search`, diagnostics, `ast:` searches and outlines, the debugger with debugpy and js-debug, static and rendered `web:` reads, and Doctor. Doctor reports dependencies that are missing on the target. The Bash, Java, Delve, Ruby, Julia, R and PowerShell debug adapters and the VS Code debugger backend remain unavailable over Windows SSH.
- Doctor checks that the browser can open a headless page, not only that it prints a version. If it cannot, Doctor offers to have the agent set up a browser on the selected host and checks again afterwards. Installing anything or changing persistent configuration needs a separate approval. Direct HTTP(S) reads keep working without a browser.
- File hooks:
  - Hook events and edit plans carry the `toolCallId` of the call that changes the file.
  - Plans mark a removal with `deleted`, so a policy can tell a deleted file from an empty one.
  - Directory copy and move run the before-edit hook for every regular file they create or replace.
  - A new after-delete hook (`connectAfterDeleteHook`) runs after a successful Delete.
  - Write shows a hook's complete denial reason instead of clipping it.

### Fixed

- Delete on Windows SSH targets is much faster: removing a directory of 24 files took 12.65 s and now takes 0.80 s. If a removal reaches its deadline, the result lists the paths it removed and where it stopped.
- Wide edits in files larger than 16 Mi UTF-16 code units are accepted after the agent has read the affected lines across several Read pages of the same unchanged file. Before, such edits were refused even after every page was read.
- When Search refuses an edit through one of its anchors (a bulk token selection or a separate-word location hint), the TUI shows the actual reason instead of a generic invalid-anchor error.
- A session resumed in a shared Pi process uses its own project's Codemode panel setting, so Codemode child panels show or stay hidden as configured.
- Read previews of CRLF files and debugger source no longer show `�` at the end of each line.

## 1.0.1 — 2026-11-23

### Fixed

- `lsp_search` no longer aborts a whole query when one workspace symbol cannot be anchored. It returns the hits it can resolve and lists the skipped symbols.
- `lsp_search` finds the declarations of an exact name in every project under the searched directory. Before, a language server that indexes only the projects it has loaded (clangd with several compilation databases, gopls with several modules, TypeScript with several projects) could miss a declaration in a sibling project and still report a complete result. The files that write the name are now opened so their own server answers; files past a limit of 64 are reported as unchecked and make the result incomplete.
- Vue and TypeScript projects: a declaration in a nested TypeScript project is found, and an import binding is no longer reported as the definition of the symbol it imports.
- Go and Rust: qualified names that the server's index spells differently from the file outline are anchored to their real declaration. This covers Go methods with a pointer receiver (`Engine.Start` for `(*Engine).Start`), struct fields (`Holder.Value`) and Rust alias entries. Two types with a member of the same name stay distinct, and a stale range never anchors a different declaration.
- When a server caps its `workspace/symbol` reply (gopls at 100 candidates, rust-analyzer at 128 by default), `lsp_search` marks the result incomplete, names the server, and does not offer an anchor for all matches.

## 1.0.0 — 2026-11-22

### Breaking changes

- Edit selectors have new names. Update saved calls and Codemode scripts:

  | Tool                                | Before                      | Now                            |
  | ----------------------------------- | --------------------------- | ------------------------------ |
  | `replace`, `delete`, `copy`, `move` | `start`                     | `at`                           |
  | `replace`, `delete`, `copy`, `move` | `start` + `end`             | `from` + `through`             |
  | `copy`, `move` destination          | `targetStart`               | `targetAfter`                  |
  | `copy`, `move` destination          | `targetStart` + `targetEnd` | `targetFrom` + `targetThrough` |
  | `insert`                            | `anchor`                    | `after`                        |
  | `insert`                            | `anchor` + `before: true`   | `before`                       |

  `from` and `through` include both matches. Use `after` or `before` instead to leave the opening or closing match out of the range. In a destination, `targetAt` replaces one match and `targetBefore` inserts before it. The new text still goes in `text`.

- Codemode scripts get tool-specific values:
  - `read` returns the full text in `.text`. Pass the Read value or its `id` to another tool to keep the selection. Raw reads return base64 bytes, directory reads return their entries.
  - `search`, `ast_search` and `lsp_search` return a list of matches. Use a match's `id` or the result's `id`; Search no longer has a `result` field.
  - `file_search` and `semantic_search` return arrays of paths. `diff` returns the diff as a string.
  - Terminal calls return `output`, `exit_code` and `session`, plus log and timing fields.
  - Edits return a selection ID when they can confirm the new text.
  - A failed call returns `null` and shows up in the script's failure summary. A command that ran and exited with a nonzero code still returns its exit code.
- Write takes images in the `image` field. `content` is always text, so a JSON string or a path that looks like an image is written as text.
- Check a file with `diagnostics({ path })` instead of `read({ path: "diagnostics:…" })`. The `diagnostics` view of Read still shows findings next to the code.
- The `symbol:` edit selector is gone. To rename a symbol, find its declaration with `lsp_search` and replace its name capture with the new name.

### Added

- `outline` lists a file's declarations page by page, without their bodies.
- `diagnostics` checks a file without reading it.
- Read accepts several sources in one call. In Codemode it returns one value per source, in order, with `null` for a source that failed.
- Search takes a list of files and folders as its scope and supports `AND NOT` and a leading `NOT`. Quotes in an ordinary query are matched literally.
- Terminal sessions can be named, renamed, listed and searched with a regex. The session log stays readable after the process exits.
- Windows SSH targets support file operations, search, Git changes and PowerShell terminals. On native Windows, local commands run in PowerShell and `remote_bash` runs commands on configured Linux targets.
- `ast_search` works out of the box: ast-grep ships with the package on supported platforms.

### Changed

- Text copied from Read or Search works as an edit selector, including line anchors. Search's `⟦ ⟧` highlight markers are ignored when the text doesn't match with them.
- When a selector is missing, outdated or matches several places, the error shows the current lines and a ready call to fix it. To change every occurrence, use an all-match selector.
- An edit over a large range you haven't read is refused until you read it.
- Edits change only the selected text. Line endings and look-alike characters elsewhere stay as they were. Replacing whole lines keeps the line ending of the last one, and deleting whole lines removes their line breaks too.
- Read marks a file that has no final newline. The marker is not part of the text in Codemode and can't be used in an edit.
- A selection stays valid after edits elsewhere in the file, including moved blocks and appended lines. If an edit can no longer tell repeated matches apart, it stops.
- Write refuses to overwrite a file that changed since you last read it, and suggests a targeted edit or a fresh Read.
- Parallel edits to one file wait for each other. In a Codemode batch, an edit whose selection no longer resolves fails on its own, and the result lists the failed edits.
- `file_search` stops at `limit`: 100 by default in direct calls, no limit in Codemode. After 30 seconds it returns the paths found so far and says the search is incomplete.
- Search times out after 30 seconds by default; the limit can be raised to 120 seconds. Edit locks, language-server requests and SSH transfers also time out instead of hanging.
- Search reports loose matches, such as the words found separately, as hints. A hint can't be used as an edit selection.
- Rust diagnostics no longer start a Cargo build. Compiler checks and Clippy run only when you turn them on.
- Built-in `rustfmt` uses the project's edition and formats only the edited file, and only if that file was already formatted.
- SSH reuses Pi's OpenSSH connections, streams large transfers and reconnects if the network drops while connecting.

### Fixed

- C and C++ navigation tells overloads and redeclarations apart. References and renames retry when other edits change the files during the request. When clangd can't cover all the files it needs, the result says so and a rename changes nothing.
- `lsp_search` skips results in files that no longer exist.
- On Unix, a terminal keeps the last of its output when the process closes the terminal.
- If an SSH connection drops during a write, the result says the effect is unknown, so you can check the target before trying again.

## 0.9.8 — 2026-11-08

### Fixed

- Extensions that typecheck against pi-agent-ide no longer report missing `cross-spawn` types.

## 0.9.7 — 2026-11-08

### Fixed

- Extensions that import `pi-agent-ide/api/*` from their own dependencies no longer load a second copy of Pi's packages, so Pi starts faster with them.

## 0.9.6 — 2026-11-08

### Changed

- Pi starts faster with pi-agent-ide installed: the image processing module loads on first use instead of at startup.
- Pi loads pi-agent-ide from a local checkout about four times faster.

### Fixed

- Renames and other edits from a language server shared by several Pi sessions are no longer rejected as stale when another session's text reaches the server during the request.

## 0.9.5 — 2026-11-08

### Added

- Pi sessions on one machine share a local language server with the same configuration.
- Language servers stop after 10 idle minutes. New setting `lsp.idle-timeout` sets the delay.
- Python falls back to `pyright` when `basedpyright` is not installed.

### Changed

- Several Pi sessions can edit the same file at once without losing edits.
- Edits replace files in one step, so other programs never read a half-written file.
- `symbol:` targets, `lsp_search` and `ast_search` work on files that other sessions edit at the same time.
- Language servers watch only files inside the project.
- Reading and editing large files uses less memory and CPU.

### Fixed

- pyright and basedpyright no longer report a file with errors as clean.
- rust-analyzer no longer returns missing symbols or diagnostics while the project loads, and no longer exits on saves during startup.
- Requests cancelled by a language server because the file changed are sent again.
- `lsp_search` with `calls` no longer fails when the server supports only one call direction.
- A language server that exits during startup is reported at once with its error.
- Clippy findings are reported when Cargo stops on a compile error.
- Cancelled or timed-out lint and format commands stop all processes they started.
- Pi's memory no longer grows with every edit of a large file.

## 0.9.4 — 2026-11-03

### Fixed

- Reading PDFs no longer prints PDF.js warnings over the Pi input. PDF reading errors are still reported.

## 0.9.3 — 2026-11-01

### Semantic code search

- `semantic_search` finds project code by meaning. `/semantic-index` prepares the selected engine and indexes the project. The tool stays hidden until the selected index is usable; ordinary search works independently.
- ColGREP is the default engine; Vera is also available in `/agent-ide-settings` and uses a local CPU model. Each engine keeps a separate index; switching engines does not create or delete an index. Searches refresh the selected index and report update failures.
- Project searches return ranked files once each with counts of distinct retrieved candidates, not occurrences. Searches support directory and file scopes, plus include and exclude globs. A file search returns bounded, approximate line ranges. Vera's scoped or filtered searches may omit relevant results.

### Settings

- Supported settings, including semantic engine selection and display preferences, apply on save without a reload. The menu marks effective changes that still require a reload; reverting them clears the indicator.
- Exiting settings with unsaved changes asks whether to save or discard them. No prompt appears if nothing changed.

### Doctor command

- The doctor command is now `/agent-ide-doctor`; `/pi-agent-ide-doctor` is no longer available.

## 0.9.2 — 2026-10-31

### Security

- The bundled `oxfmt` dependency is updated from 0.64.0 to 0.75.0. Installing Pi Agent IDE no longer pulls `tinypool` 2.1.0, so `npm audit` no longer reports its critical advisory.

## 0.9.1 — 2026-10-30

### On-demand tool guidance

- Terminal and debugger instructions now load on demand, reducing always-on tool metadata.
- Extension authors can register additive tool descriptions, parameter help and guidelines through `pi-agent-ide/api/capabilities`, with optional discovery loaders. Tool execution and permissions stay unchanged.
- Capability discovery results render without internal protocol markup in the terminal UI.

### Consistent text selections

- Insert now adds text at an exact selection's start or end instead of expanding it to whole lines. Whole-line selections still add needed line breaks.
- Copy and Move preserve selected text and line endings, independent of the destination. A whole-line source includes its own LF or CRLF even when the destination is a character selection.
- Deleting an unterminated final line no longer consumes the preceding line separator. Empty Replace removes the same range as Delete.

### Model compatibility

- OpenAI Responses keeps optional IDE arguments optional, including tools discovered during a conversation.

## 0.9.0 — 2026-10-26

### Search split into focused tools

- `select` is removed. Narrow a `read`, `search` or edit result by searching inside it: a regex for a span between markers or part of a line, `ast_search` captures for construct parts, and `SEARCH#…:line` references for whole lines.
- New `ast_search` finds code by syntax with ast-grep, in files or inside a `read`, `search` or edit result, for every language ast-grep supports. Pass a `pattern` with `$NAME` and `$$$ARGS` captures, or an ast-grep `rule` with a `language` for relations such as `inside`, `has`, `not`, `follows` and `precedes`. With a result as `path`, `relation: "enclosing"` returns the function, class or call that contains each range, for example the function around a text match.
- New `lsp_search` asks language servers for symbols and references (`query`, with `references: true` to follow them outside the scope), one declaration as an editable selection (`declaration: "file#selector"`), and references with incoming and outgoing calls (`calls`). It replaces the `symbols:` query and `navigation` in `search` and the `symbol:` and `graph:` sources in `read`. Editing through `symbol:<file>#<selector>` paths and native rename are unchanged.
- New `file_search` finds files by glob or partial name, locally or over SSH. It replaces the `files:` query in `search`.
- `include` and `exclude` in `file_search`, `ast_search` and `lsp_search` keep brace alternatives such as `**/*.{cmake,txt,h}` as one glob. Before, the commas inside the braces split it into broken parts.
- `file_search` on a very large tree no longer crashes Pi with `Invalid string length`. It returns the first matches and reports that the list is incomplete.
- `search` now covers text in files, web pages, guides and terminal output. The `ast:`, `symbols:` and `files:` prefixes are searched as plain text.
- In Codemode, `ast_search`, `lsp_search` and `file_search` return `{ result, hasMatches, complete }`, like `search`.

### Smaller prompt

- Tool descriptions, IDE rules and agent guides are shorter: with only Pi Agent IDE loaded, tool declarations shrink from about 36,000 to 23,000 characters and the attached guides from about 40,000 to 13,000. Enabled plugins add their details to individual tool fields, so a disabled plugin adds nothing.

### `search`

- `multiline: true` lets a text or `regex:` query match across lines, in files and inside a result's ranges. A match never crosses a range boundary. Matches show their end line and the matched lines.
- A search with a small `limit` now always shows a matching line and its reference for each compacted file, instead of only a count.

### Editing

- `write` can save images that `read` returned, such as a screenshot or an image file. Several frames are written as numbered files.
- Paired `start`/`end` selectors keep character boundaries when an endpoint is part of a line, so an edit inside a sentence changes only that span. When both endpoints are whole lines, such as BEGIN/END marker lines, the selection still takes those lines. A literal start that begins with blank lines no longer deletes the preceding paragraph.
- An empty optional anchor, such as `end: ""`, behaves like an omitted one instead of failing the edit.
- `copy` or `move` of a whole-line literal over an exact character range no longer adds an extra line break.
- Failed edits keep the provider's retry timing, such as a rate-limit cooldown.

### `read`

- The `jq:` view also works on JSON that a provider returns, not only on files. A jq result is read-only: to edit, read the source normally.
- Text files that mention a PDF header or start like a BMP or GIF signature, such as source code, read as text instead of failing. Files declared as PDF or image still fail clearly when they are invalid.
- In Codemode, a failed `read` returns `{ status: "error", errors }` with the provider's retry timing, instead of a plain string. Each error message keeps the recovery steps a direct call shows, such as close path matches.
- When a resource provider reports its own failure for `source#fragment`, `read` shows that failure instead of retrying the fragment as a text anchor.

### Processes

- In fullscreen mode, click a process in the panel below the editor to open its details. The command and keyboard navigation work as before.

### Sessions

- IDE tools no longer disappear when Pi switches sessions, for example on resume or fork, after the installed package files changed while Pi was running.
- A provider request that finishes after Pi replaced its session, such as a cache-warming refresh, no longer reports `This extension ctx is stale` errors from Pi Agent IDE.

### Removed

- Window and display capture, website screenshots and sequences, and process discovery (`process:` resources and search) are removed. Desktop observation moves to Pi Agent Computer Use (to be released). Terminal images and sequences, web page text and ordinary image and PDF reading stay.

### Claude subscription connectors

- IDE tools appear once in the system prompt and the Codemode catalogue when a Claude subscription connector also registers aliases for them. The aliases still work.

### For extension authors

- `pi-agent-ide/api/standalone` hosts resource tools with namespaced, deferred declarations without loading the full IDE.
- Semantic `write` and `insert` actions can return images to the model alongside their text summary.

## 0.8.4 — 2026-10-22

### Editing

- Saving an edit to a deeply nested file, such as a large C++ source, no longer freezes Pi.

## 0.8.3 — 2026-10-21

### Debugger and terminal

- After a package update and `/reload`, debugger and terminal sessions no longer reuse a manager built by the old code, so VS Code debugging keeps working. Sessions started before the update end at that reload.

## 0.8.2 — 2026-10-20

### Debug through VS Code

- When the project is open in a VS Code window with the [DebugMCP](https://github.com/microsoft/DebugMCP) extension, `debug` runs the session in that window by default. You see its breakpoints and session in VS Code, and the same `debug:` resources, Insert actions and Delete work as before. Install the extension with `code --install-extension ozzafar.debugmcpextension`.
- Choose the backend with `backend`: `auto` (default) uses VS Code only for a local project open in a DebugMCP window with no active debug session and no `args` or `mainClass`; `vscode` fails with the unmet condition instead of falling back; `native` always uses the installed adapter. `adapter` is now required only for native sessions.
- Launch a `.vscode/launch.json` entry with `configuration`, for example to pass arguments or debug a compiled executable, or debug one test with `test`.
- Pi never takes over a debug session you started and removes only the breakpoints it added. Set `PI_DEBUGMCP_PORT` if you changed `debugmcp.serverPort`. Doctor reports whether the VS Code backend is available and shows the install command when DebugMCP is missing.
- On Windows, find the VS Code window regardless of drive-letter case. A start that VS Code never begins fails after 60 seconds with a hint and can be retried. In Remote-WSL windows, stopped frames keep their function and line, and the file is taken from Pi's breakpoint when VS Code does not report it.
- A failed debugger action, such as a start that cannot launch, shows the debugger's own reason instead of "file operation failed".

### Terminal

- On Windows, finished terminal sessions no longer leave a `conhost.exe` process running until Pi exits, and short PowerShell commands start about three times faster.
- Keep only the 50 most recently finished terminal sessions in memory. Older sessions are released; their full output log stays on disk, and background sessions whose completion you have not yet received are kept.
- Show delayed terminal completion notices under the call that launched the command.

### Codemode

- Search in Codemode returns `{ result, hasMatches, complete }`, so scripts can check for matches without parsing text. Pass `result` to other tools as before; direct Search output is unchanged.
- Read of an image returns a native image value that scripts can pass to `image()` or `models.classify()`. Multi-frame reads return every frame.
- Nested IDE panels show each call's recorded execution time.
- Extensions that provide resources can return a value to Codemode scripts, and their receipts stay visible in nested panels.
- Local MCP aliases of IDE tools, such as those from Claude connectors, keep the native IDE results and Codemode rendering.

### Approvals and YOLO

- Operation approvals use one shared dialog with **Deny**, **Allow once** and **Allow for session**, shown one at a time and marked as waiting in Herdr. Other extensions can use the same dialog. Without a UI, the operation is refused.
- Add **YOLO: allow all operations** and **YOLO: filesystem operations** in `/agent-ide-settings`. They are off by default; extensions can register their own YOLO setting, and an explicit extension setting wins over the common one.

### Editing

- A write that was saved stays reported as applied even when reading it back fails.
- A rejected Copy destination no longer blocks a valid source selection.
- Issued result references are checked before filename anchors, and rejected references show a safe reason in the panel.

### Feedback placement

- Late diagnostics summaries and advisory code-review notices appear under the tool call that caused them.

### Pi 1.3

- On Pi 1.3.0 and newer, resumed sessions keep Pi's restored tool loadout, so a tool removed with `--tools -name` stays off. Tools excluded in settings remain unavailable. Pi 0.99.1 or newer is still supported.

## 0.8.1 — 2026-10-11

### Settings and help

- Ask the agent to explain Pi Agent IDE or configure it for your workflow. The new setup skill uses the registered settings catalog, asks for Project or Global scope and preserves unrelated settings.
- Open `/agent-ide-help` for a short, scrollable settings guide. A one-time setup hint appears across the installation without entering the model's context.
- Choose **Show tool results from Codemode**, an Off/On setting that defaults to Off. It controls extra successful IDE panels, not Codemode's script or output. On follows each tool's presentation setting; errors and expanded history remain available.
- Add **Developer mode**, off by default. It enables `/agent-ide-tip` for manually previewing the setup hint; automatic startup hints remain independent.

### Search and editing

- Search packaged guides through `docs:all` or one `docs:<id>`, with literal or regex queries, case and whole-word options, and bounded results. Guide matches are read-only.
- Keep result-scoped Search inside selected source ranges, including Boolean queries and text containing colons. Reject changed numbered Search references while preserving query refresh for complete all-match references.
- Preserve issued selections when Codemode batches same-file edits. Return verified follow-up targets for Replace and Insert after formatting, keep unrelated edits concurrent and count grouped replacements per file correctly.
- Preserve blocked-edit recovery feedback and bound errors even when a later guard replaces them. Explain failed writes and require rereading resources before retrying uncertain effects.

### Filesystem guards

- Apply temporary-directory cleanup rules consistently to Delete and removed Move endpoints. Recognize exact `tmp`, `.tmp`, `temp` and `.temp` path components while preserving protected-path, tracked-content and hook checks. Show Herdr's waiting state during filesystem approval dialogs.

## 0.8.0 — 2026-10-09

### SSH workspaces

- Add configured Linux SSH targets to the existing IDE tools through `ssh://target/path`. Use project settings by default and global settings only when requested. Keep authentication and host-key trust in OpenSSH; unused targets open no startup connections.
- Read remote files, directories and raw byte ranges. Search remote text, file paths and AST patterns with the target's installed tools. Keep returned anchors and source selections usable across follow-up calls and native Codemode.
- Edit remote files with snapshot checks and text undo. Copy and Move files, directories and symlinks between local and remote locations or between configured targets. Apply deletion and transfer guards on the machine that owns each path.
- Run Bash with a remote `cwd` and a real PTY. Keep shell output, interactive input, screen reads and completion notifications available through ordinary `shell:` resources.
- Run language servers, linters and formatters on the selected target using its project settings and installed tools. Keep diagnostic paths, symbol navigation and semantic rename tied to that target.
- Read remote Git changes and use Stage, Unstage and Undo against the target's worktree and index.
- Launch target-owned debugger sessions with an SSH `cwd`. Keep source paths and breakpoint locations remote, and require the selected adapter on that target.
- Add remote process discovery and metadata, native Linux window/display capture, and explicit `web:ssh://target/https://...` reads and browser captures. Missing target facilities fail without a local fallback; ordinary web URLs still run locally.
- Let `/pi-agent-ide-doctor ssh://target/path` inspect and configure an explicitly selected remote project. Add `docs:ssh` setup guidance before any target exists and direct agents to read it when asked to work over SSH.

### Remote safety and cleanup

- Keep file selections, diagnostics, Git operations and process identities separated by target. Reject unknown targets and unsupported source combinations instead of silently using local files or tools.
- Resolve temporary-deletion settings from the remote account and project. Local settings do not grant remote deletion permission; protected paths, tracked contents and hooks remain guarded.
- Clean up only processes owned by each SSH command channel, including descendants that start new sessions. Report interrupted operations and uncertain cleanup honestly rather than claiming rollback or successful termination.

### Known limits

- `fwcd/kotlin-debug-adapter` 0.4.4 can run past verified breakpoints; a verified breakpoint does not guarantee a stop.

## 0.7.3 — 2026-10-09

### Directories and symlinks

- Let Delete remove directories recursively and unlink symlinks, including broken links, without following their targets. Protect project roots, ancestors and Git control paths; require host approval for tracked/staged and external targets. Refusal or an unavailable dialog prevents removal.
- Add `connectBeforeDeleteHook` for whole-object deletion and directory/symlink Move removal. A denied or failed hook blocks the operation; allowing never bypasses built-in protection.
- Let Copy merge a directory into the exact target path while keeping destination-only entries. Let Move replace the exact target directory. Both preserve file bytes, empty directories and symlink text, and reject aliases, overlapping trees, symlink destinations and type conflicts before writing.
- Allow configurable temporary roots for directory/symlink Delete. Defaults cover project and home temporary directories and the system temporary directory. Global and project settings can extend or replace them. Eligible descendants skip external/non-Git confirmation, but hooks, protected paths, tracked/staged contents and failed Git checks remain guarded.
- Report recursive filesystem failures after dispatch as unknown effects. Recursive operations have no rollback; inspect source and target before retrying.

### Editing and tool composition

- Return compact file Write receipts instead of repeating file content, diffs and diagnostics in model context. Keep full user-facing panels and whole-file follow-up selections; terminal input keeps its own receipt.
- Preserve per-resource Move rollback evidence. Distinguish restored resources from failed or uncertain restoration in agent results and user-facing diffs.
- Accept empty Move selections and paired zero-width points as no-ops without writing. Paired points select only the unchanged destination.
- Delete declarations through direct `symbol:` paths. Route `symbol:<file>#<selector>#name` replacement through semantic rename in native Codemode rather than declaration-text replacement.
- Keep original source selections behind compact AST Read overviews. Follow-up tools use the requested source range, not the displayed outline.

### Display

- Explain shortened arguments, omitted result displays, omitted call panels and unavailable results separately in saved nested IDE displays.
- Hide internal result references from Stage's user-facing output and retain breakpoint-removal labels after deletion.

## 0.7.2 — 2026-10-08

### Bounded output without losing the full result

- Apply a shared 50 KiB / 2,000-line useful-text budget to every IDE tool, including nested Codemode calls, blocked calls and argument-validation errors. Internal references and tool guidance remain separate from this budget.
- Preserve native text blocks in small Codemode results, so JSON output remains independently readable instead of being merged into the execution summary.
- Save complete text before budget truncation in private temporary files. Read the omitted tail by line, or use `raw:` byte windows for a single oversized line. Saved output stays available until its owning runtime is disposed.
- Make Search's `limit` count compact file summaries as well as detailed matches. Large searches no longer return thousands of file summaries despite a small limit; totals and omitted counts remain accurate.
- Bound image output across the whole result, including images forwarded by Codemode: at most 20 frames, 4 million pixels and 20 MiB of encoded image data. Resize oversized images and report omitted frames.
- Keep complete source selections and edit effects behind bounded previews. Truncating a display does not shorten a later Read, Select, comparison or mutation input.

### Editing and composition

- Make Write save the file and finish post-edit processing before returning, even inside Codemode. Its result selects the complete saved file for the next tool. Writing identical content leaves the file untouched and does not rerun post-edit handlers.
- Keep terminal result references usable after sending text or keys. Live terminal actions no longer trigger filesystem-target warnings or appear as saved files with internal command markers in Codemode results.
- Preserve Copy's destination selections through batched edits and formatting. Report unchanged destinations as no-ops rather than successful writes, and explain when a confirmed follow-up target is unavailable.
- Distinguish edits that were not applied, writes that remain applied after post-edit failure, successful rollback and failed or uncertain restoration. Keep those outcomes visible in both agent results and nested tool panels instead of implying that an error always means nothing changed.
- Remove the `flush` tool. Native Codemode completion and dependent source-tool calls commit pending edit batches; no explicit flush call is needed.

### Reading, search and tool guidance

- Explain empty sources, `limit=0` and offsets past the end separately. Read continuation hints identify the source and retain the requested views; raw reads state when their output was limited.
- Return clearer source errors and cancellation messages. Unsupported views and content explain what to change instead of silently implying a successful conversion. Unsupported web binaries are identified as metadata and byte previews, not document text.
- Mark incomplete Search coverage explicitly, so an incomplete result cannot be mistaken for proof of absence or used as an edit scope. AST overflow results also explain how to narrow the request.
- Clarify exact selections, comparison windows, source references, Git change anchors and shell-specific command syntax. Stage failures now explain stale anchors and possible index changes before a retry; Undo declares its required change selector in the tool schema.

### Debugger and model compatibility

- Refresh debugger state when delayed stop or exit events arrive. Track adapter-relocated breakpoints and later binding changes, and refresh displayed local variables after evaluation.
- Preserve omitted optional IDE tool arguments on Copilot's Responses route instead of letting implicit strictness turn them into required fields. Explicit strictness and other tools remain unchanged.

## 0.7.1 — 2026-10-05

- Reduced prompt size by keeping internal result structures out of agent-facing tool schemas.
- Restored readable string results for agents. Structured records stay internal because exposing their layout made tool use more complicated.
- Preserved tool composition, including Read, Search, Select, editing and Codemode store/load. Results carry registered references instead of exposing internal fields.
- Made Copy and Move replace existing destination files without a separate overwrite flag.

## 0.7.0 — 2026-10-05

### Native tool composition

- Compose Read, Search, Select and editing tools through source-backed results and exact snapshot targets, including sparse and multi-file selections. Reject stale or incomplete inputs without widening their scope.
- Search within returned Read and mutation targets. Keep mutation change records and destination targets available for follow-up work, with explicit reasons when a text target cannot be returned.
- Expose AST captures as source targets and LSP symbol identity and definition/reference roles. Follow references outside a seed scope only when explicitly requested.
- Remove Apply, its grouped undo receipts and preview settings. Use ordinary tools through native Codemode; per-file text undo and Git change undo remain. Native copy/move pairs selections rather than concatenating and broadcasting them.
- Fix empty-file creation so successful native writes report truthful applied effects and return usable targets.

### Select

- Add guarded text boundaries, marker pairs, slices, trimming, splitting, line expansion and exact insertion positions, preserving UTF-16 and CRLF boundaries.
- Add source-local range operations: containment, intersection, subtraction and explicit merging, without filling gaps between selections.
- Add JavaScript and TypeScript AST enclosing constructs, navigation and named parts. Select call arguments and function parameters with owned separators; refuse ambiguous neighboring comments instead of guessing or repairing syntax.

### Search and presentation

- Suggest bounded possible identifier names after eligible zero-result searches, with separate exact candidate scopes. Keep quoted, Boolean and explicit-protocol queries exact.
- Unify structural and text search panels and keep agent guidance out of fuzzy user cards.
- Skip LSP providers that do not support workspace symbols instead of sending unsupported requests.

### Mutation diffs

- Keep whole replacements visible when old and new blocks share no trimmed line. Avoid unnecessary character refinement while preserving the existing time, pairing and size limits, precise small-edit highlights and truthful unavailable state for unfinished comparisons.

## 0.6.4 — 2026-10-03

### Native Pi integration

- Support Pi 0.99.1 and newer hosts with native tool namespaces, discovery, and Codemode execution.
- Keep the built-in edit placeholder hidden from declarations, discovery, and nested calls.
- Return structured IDE and shell results with explicit success, error, and partial outcomes.
- Batch sequential Codemode text edits against shared snapshots and expose committed results through `flush()`.
- Run disjoint Read, Search, and editing operations concurrently while preserving ordering and rollback protection for shared resources.
- Attach first-use guides without blocking or replaying tool calls, and preserve guidance across nested calls and session navigation.
- Keep IDE panels visible for nested calls, show final batch diffs without duplicate bookkeeping panels, and preserve bounded history and native usage accounting.

### Installation

- Fix Windows package entrypoint resolution and installation from npm archives.

### Editing and reading

- Suggest up to three nearby workspace paths when a local file is missing, without reading another file automatically.
- Preserve neighboring blank separators when exact-text anchors already include a newline.
- Bound large committed Apply results before serialization and keep full results addressable.
- Preserve structured source data when AST output exceeds the preview budget.
- Run independent post-read handlers concurrently while applying their transforms in order.
- Document jq views for JSONL inspection.

### Search and presentation

- Search converted HTTP pages by URL, including regular-expression queries.
- Execute Boolean search without unsupported generated lookaround expressions.
- Keep Search footers within narrow terminals, including 40-column layouts.
- Refresh diff caches after native theme palette changes and preserve panel backgrounds and keyboard focus.
- Show precise character-level edit highlights and bound diff comparisons; report unavailable totals when comparison limits are reached.
- Keep known added and removed lines visible when detailed pairing reaches its limit, and avoid repeated short-string similarity work.
- Remove the redundant Git preview channel.

### Terminal

- Release foreground terminal waits as soon as Pi accepts user steering. Keep the same command running in the background with retained output and normal completion notifications; follow-up messages keep their existing wait behavior.
- Send one stale reminder per terminal session, including across reloads, while keeping completion notifications.
- Expose the actual shell, executable, and command syntax to agents, including PowerShell guidance on Windows.

### Optional code review

- Add opt-in background Jev review of saved diff fragments against user-defined YAML rules, without blocking edits or replacing diagnostics.
- Ship a separately enabled rule-capture skill that proposes reusable review rules and waits for confirmation before saving them. Both features are off by default.

### Debugging

- Fix the Java debugger lifecycle on Linux and native Windows with a dedicated java-debug/JDT LS backend. Start owned JVM targets suspended so the first breakpoint is not missed, and preserve source, locals, continue, and termination handling.
- Route deletion of terminated debugger sessions and breakpoints through the debugger resource handler.
- Bound replayable DAP events so noisy debug targets do not grow the queue without limit.
- Check each debugger's own executable or configured adapter path instead of applying Python or JavaScript probes to unrelated adapters.

## 0.6.3 — 2026-09-27

### Editing

- Keep explicitly supplied trailing newlines when appending after an unfinished final line, and reject empty inserts without changing the file.
- Add optional blank-line separation for standalone insert and linewise Apply so separate blocks do not join neighboring paragraphs.

## 0.6.2 — 2026-09-18

### Debugging and terminals

- Let agents evaluate expressions in the selected stopped debugger frame and show the result directly in the debugger UI.
- Add timed image sequences for live terminal resources, including configurable duration, frame interval, and scale.

### Search and vision

- Render structural AST search results with the same grouped files, match highlighting, context, and compact expansion behavior as ordinary text search, while preserving exact `SEARCH#` references for agents.
- Route Agent IDE-owned Linux application windows through native Linux capture under WSL instead of treating their PIDs as Windows-host processes.

## 0.6.1 — 2026-09-17

### Progressive guidance

- Add addressable `docs:` resources for focused debugger, diagnostics, editing, Git, JSON, reading, search, terminal, and vision guidance.
- Stop the first matching tool call before execution, return its complete guide, and let the agent retry with the required instructions in context. Explicitly reading the guide first skips this gate.
- Keep shell commands for execution and direct agents to guarded editing tools instead of shell-based file edits.

### JSON reading

- Add parameterized `jq:` views for filtering and transforming filesystem JSON with the real `jq` executable.
- Apply normal Read pagination to transformed JSON output and return clear parser and execution failures.

### Apply

- Add composable selection sets for slicing occurrences, combining non-overlapping ranges, limiting candidates to scopes, and expanding matches to complete lines.
- Add zero-width start, end, before, and after destinations for inserting copied or moved text without replacing existing content.
- Add symmetric global and document mutation forms, document-scoped flush checkpoints, and deletion through opened document handles.
- Separate the complete Apply scripting reference from the lighter standalone editing guide and prefer content boundaries over unverified line ranges.
- Make batched standalone edits the default for independent, predetermined changes in one or several files; reserve Apply scripts for computed, conditional, or transactional workflows.
- Speed up large Apply transactions by batching text operations while preserving snapshot guards and per-operation outcomes.

### Tool behavior and presentation

- Require project evidence before running built-in formatters, so an installed formatter no longer changes files in an otherwise unconfigured workspace.
- Add Full IDE and Text Editor capability presets, with explicit module choices layered on top.
- Add Full, Compact, and Disabled presentation modes for Apply previews, diffs, Read, Search, and terminal output.
- Bound compact Read rendering for large results so the terminal stays responsive without reducing the content available to the agent.

## 0.6.0 — 2026-09-16

### Agent vision

- Let agents discover running processes and read process metadata.
- Let agents inspect application windows, full displays, and rendered web pages as images. Agent-owned windows are available by default; arbitrary windows and full displays require separate opt-in settings.
- Add image sequences for observing changing interfaces and media over time.
- Let agents choose sequence duration, frame interval, image scale, normalized image regions, and grid cells.
- Add executable allowlists for desktop applications that agents may inspect without unrestricted window access.
- Support Linux and macOS capture through `node-screenshots`, plus visible Windows-host windows and displays from WSL.

### Apply

- Keep successful independent changes when another operation in the same transaction fails, and report the outcome of each operation.
- Add selection-set replacements, removals, copies, and moves for exact matches and structural-search results.
- Add whole-file create, copy, move, and delete operations to Apply scripts.
- Refresh open files after `flush()`, preserve line endings for line-based edits, and skip post-processing for files that were subsequently moved or deleted.

### Windows

- Add native Windows support for Agent IDE debugger workflows, filesystem identity, language detection, command launchers, and executable discovery.
- Improve debugger support across the Windows language toolchains that are available on the machine.

### Settings

- Add editable settings for sequence duration, frame interval, image scale, and allowed executable names.

## 0.5.1 — 2026-09-14

### Sessions and processes

- Keep active terminal and debugger resources alive across extension reloads, so agents can reconnect to the same `shell:` and `debug:` sessions.
- Add terminal input mode to the process panel. Press `i` in a terminal detail view to send text and keys, and press Escape to return to the normal view.
- Keep foreground terminal waits running in the background when an agent turn is interrupted instead of reporting them as aborted.
- Bound terminal-search output in the TUI while keeping the complete search result available to the agent.

### Reading and search

- Return a bounded hex and ASCII preview for unsupported HTTP binary responses instead of downloading the full body or failing without useful content.
- Preserve native image reads when a server reports a generic binary content type for a known image URL.
- Keep search results when a file or terminal log changes during the search. Stale results remain visible, but unsafe anchors are omitted.

## 0.5.0 — 2026-09-13

### Debugging

- Add agent-native debugger sessions backed by the Debug Adapter Protocol. Agents can launch programs, set and remove breakpoints, continue execution, step through code, inspect stopped source, and terminate sessions through addressable `debug:` resources.
- Add verified Linux adapters and project checks for JavaScript, TypeScript source maps, shell scripts, C, C++, Rust, Swift, Zig, Java, Kotlin, C#, Python, Go, Dart, PHP, Ruby, Lua, PowerShell, R, Julia, and Elixir.
- Bring terminal and debugger activity into one `/agent-ide-processes` panel with live state, elapsed time, source context, and session controls.
- Keep active debugger sessions attached across extension reloads, preserving their `debug:` resources and stopped state.

### Transactional Apply

- Replace full-file rewrites inside `apply` with a snapshot-guarded editor API. Scripts open immutable file snapshots, stage exact text and whole-file changes, and commit them together with an explicit `apply()` call.
- Validate every staged operation before writing. If a multi-file commit fails after writing starts, Apply attempts to restore the original files and reports whether rollback completed.
- Return a session-scoped `APPLY#` receipt to the agent after a successful commit. `undo` can use it once to restore every touched path together, refuses stale receipts before changing files, and reports any restore or compensating-rollback failure.
- Keep the undo receipt out of the user-facing Apply result. Undo itself uses a compact success or failure status with the number of restored files.
- Compact long Apply source previews to a useful head and tail, and render explicit `result()` values as first-class result blocks.

### Terminal reliability

- Replace the generic `run` tool with `bash` on Unix-like systems and `powershell` on Windows. Commands still run in the user’s configured system shell, whose syntax is included in the agent guidance.
- Preserve foreground commands when the agent turn times out or is interrupted. They continue as background sessions instead of being terminated, and interactive prompts return control without losing the process.
- Add configurable foreground wait timeouts and report process timeouts, signals, failures, and successful exits as soon as they happen.
- Wake an idle agent when a running background session produces no output for two minutes. Repeat the notice every two silent minutes until the session changes or finishes.
- Bound terminal output in both command results and `shell:` reads. Keep the useful tail in context and save the complete output to a readable log file.
- Keep process panels live while terminal and debugger sessions change state.
- Keep live terminal sessions attached across extension reloads with the same `shell:` resource and process.

### Reading, search, and language support

- Expand AST parsing and structural search across the supported language catalog, including native parsers for Go and other non-TypeScript languages.
- Apply syntax highlighting before AST scope and anchor annotations, so structural reads keep both code colours and stable line markers.
- Promote semantic code views in agent guidance: workspace symbols for discovery, file graphs for relationships, and declaration reads for focused implementation work.
- Compact large text-search results before they consume the agent context while preserving reusable search selections.

### File operations and hooks

- Unify whole-file and selected-text operations under `copy`, `move`, and `delete`. Supplying only source and target paths performs a whole-file operation; selectors continue to operate on text.
- Show whole-file copy, move, and delete results as compact success or failure cards without repeating paths already present in the header.
- Add project and global file hooks for reads and text edits. Extensions can deny reads, reject resolved text edits and file creation before their first write, or attach feedback after a saved text edit.
- Run before-edit hooks once against the complete set of staged text edits in an Apply commit. Whole-file copy, move, and delete operations remain outside the edit-hook contract.

## 0.4.0 — 2026-09-11

### Terminal sessions

- Add a cross-platform `run` tool for synchronous and background commands. It uses Bash on Linux, PowerShell on Windows, and the system shell on macOS, with platform-specific guidance for the agent.
- Keep every run as an addressable `shell:` resource. Agents can read its output, send text or key chords, search retained output, batch input through `apply`, stop it with `delete`, and request a terminal screenshot.
- Let agents choose the virtual terminal width and height for full-screen and interactive programs.
- Deliver background completion automatically and wake the agent. Short jobs produce one completed card; longer jobs keep an initial card and add one completion card when they finish.

### Terminal interface

- Show themed terminal cards with the shell, working directory, execution mode, command, output, elapsed time, and exit status without exposing internal session IDs.
- Stream a bounded initial preview for background runs, then keep later output available through terminal reads.
- Show compact text around the changed terminal region after input. Image-capable models also receive a cropped terminal image.
- Add a `/terminals` overlay for active and recent sessions, plus detailed, compact, and hidden activity modes.

### Settings

- Add the terminal as an independently configurable feature that is enabled by default.
- Rework Agent IDE settings into a bordered panel with separate Features, Behavior, and UI tabs.

## 0.3.0 — 2026-09-10

### Composable IDE tools

- Add `apply`, a JavaScript scratchpad for combining reads, searches, diffs, guarded text edits, whole-file operations, and Git change operations in one call. Calls run in order, return structured data, and keep completed changes when a later operation fails.
- Add standalone `diff`, `copy_file`, `move_file`, and `delete_file` tools. The same operations are available inside `apply`.
- Let `apply` reuse search selections, text anchors, AST matches, inherited sources, formatter hooks, and explicitly requested diagnostics from the existing IDE tools.
- Add safe symbol operations backed by language servers. Tools can resolve declarations and rename a symbol with native reference updates when the server supports it.
- Add `raw:` reads for inspecting original file bytes without text decoding or conversion.

### Editing and post-processing

- Keep formatter, linter, and language-server discovery local to the project that owns each edited file. Files outside the active project no longer inherit its toolchain.
- Preserve successful effects, explicit results, preview arguments, and recovery details across mixed `apply` scripts. Keep empty-file creation and formatted results visible and reusable.
- Run only explicitly requested diagnostics inline. Automatic post-edit checks remain asynchronous and no longer break otherwise successful reads or edits.
- Reuse resolved search and AST selections across guarded operations, including exact replacements and multi-file scripts.

### Interface and settings

- Add incremental previews for mixed `apply` scripts, with syntax-coloured calls, results, diffs, formatting status, and grouped diagnostic feedback.
- Add settings for enabling `apply`, choosing its preview style, and managing IDE modules and feature groups from named settings tabs.
- Show ordinary read windows as line ranges, while keeping anchor-relative reads and tail reads explicit.
- Show whole-file operation names as `copy file`, `move file`, and `delete file` in tool cards and results.
- Tighten compact spacing and keep explicit output visible when reads, edits, and Git operations share one preview.

## 0.2.2 — 2026-09-08

### Agent guidance

- Clarify tool descriptions and input parameters so agents can choose the right read, search, or edit operation. Keep tool-specific details with each tool and shared workflow rules in the system prompt.
- Explain how to reuse anchors, recover from broadened searches, and batch independent edits without retrying changes that already applied.

### Editing and search

- Fix ranges that mix exact text, line anchors, and search references. Explicit start and end anchors select inclusive whole lines; insert, copy, and move destinations use the containing line boundaries.
- Fix empty replacements of whole-line selections so they remove the lines instead of leaving a blank line.
- Preserve unselected line breaks when deleting exact search matches at the end of a file.
- Fix `files:` glob matching, including nested paths, basename patterns, character classes, and brace alternatives.
- Report applied edit counts and formatting outcomes. Group repeated replacements into a compact summary with every affected file, and rerun referenced searches to report remaining matches within their original scope.

### Reading

- Show a compact, source-numbered AST overview when a supported code file exceeds the read limit. Reduce detail until it fits, and keep ordinary truncation when no usable outline is available.
- Fix AST outline positions for CRLF text and characters such as emoji.
- Remove the standalone `lines` view. Use `anchors` for source line numbers with edit references.
- Preserve Pi's native read presentation for skills, agent context files, and Pi documentation when no extra views are requested.

### Interface and configuration

- Keep local diffs aligned after formatting shifts lines. Report changes outside the displayed area or changes that cannot be assigned to one edit instead of showing misleading hunks.
- Show formatting status alongside diffs and visible background diagnostic summaries with per-file counts and expandable provider details. Send automatic notifications only for actual findings; keep pending, unavailable, and empty reports out of both the chat and the agent's context.
- Add `noAnimations` and `noPostProcessing` settings, with matching `--pi-agent-ide-no-animations` and `--pi-agent-ide-no-post-processing` flags. These can disable edit animations or automatic post-edit checks and formatting while keeping explicit reads and requested edits available.
- Name the actual formatter, linter, or language-server executable in formatting results and diagnostic messages. Show diagnostic tool names beside their counts even when the entry is collapsed.
- Deliver new diagnostic findings immediately to the chat and agent. Late findings wake an idle agent without waiting for another user message; duplicate and empty reports stay silent.
- Load built-in extension entry modules only when selected, avoiding imports for disabled built-ins.

## 0.2.1 — 2026-09-07

### Stability and Windows

- Keep Pi running when a language server closes its transport during initialization, requests, or notifications. Failed LSP connections remain unavailable rather than appearing healthy.
- Resolve Windows executable suffixes and project-local command shims consistently, including paths with spaces and Python virtual environment `Scripts` directories.
- Stop treating every `package.json` as a request to install JSONLint. Doctor now uses JSONLint settings or an explicit dependency as evidence.

### Expanded language support

- Add and correct built-ins for Kotlin, Swift, Dart, PowerShell, Ruby, Lua, R, Scala, Elixir, Zig, Julia, frontend frameworks, and infrastructure formats.
- Match native basenames such as Dockerfile and CMakeLists.txt. Limit Angular language support to projects with its native root marker, and use the correct language IDs for JSX and TSX.
- Support language-server configuration and workspace-folder requests, file watchers, and requested save notifications. Preserve diagnostic versions when file content has not changed.
- Support project-relative paths in LSP initialization options, multiline diagnostic reports, zero-based tool columns, and diagnostics at the end of a file.
- Parse line-oriented diagnostics from both output streams, including JSONLint errors written to stderr.
- Installed tool versions and native project settings remain prerequisites; support does not imply every tool version or operating system has been verified.

### Native language toolchains

- Prefer native formatter and linter settings when choosing built-ins. Find project tools in Python virtual environments and Composer's `vendor/bin`, as well as `node_modules/.bin`.
- Report missing native tools through Doctor instead of silently choosing an unrelated formatter.
- Fix CSharpier detection and diagnostic commands or parsers for .NET, Go, PHP, HTML, CSS, and Java. Keep project-wide lint findings attached to the correct file.
- Treat a failed linter with no parsed findings as a failure, not a clean check.
- Use the language server's advertised diagnostic mode, fixing Java and Go servers that publish diagnostics without supporting pull requests.

## 0.2.0 — 2026-09-05

### Editing and search

- Edit with exact text or anchors, insert before or after a target, and use search results directly for reads and edits across files.
- Search tries literal text first, then regex and individual words when needed. Quoted text and Boolean conditions keep their meaning, and fallback steps are reported.

### Background diagnostics

- Lint and LSP checks run after edits are saved, without holding up the edit result. Agents receive a compact summary in their next model context and can request details through `diagnostics:` or the diagnostics view.
- Pending and unavailable checks are reported explicitly rather than appearing clean.

### Web reading

- URL reads automatically retry in a local browser when ordinary loading fails or a page needs JavaScript. If both attempts fail, the result includes both errors.

### Interface and performance

- More consistent tool output and steadier streamed diffs, with fixes for wrapping, backgrounds, and large edits.
- Smaller saved tool histories and startup that no longer waits for optional tips.

### Configuration and agent guidance

- Built-in formatter, linter, and LSP settings can be overridden globally or per project.
- Updated agent instructions explain the available tools, search references, and editing rules.
