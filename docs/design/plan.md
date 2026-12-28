# Implementation plan

Status: the design was decided on 2026-12-28. Step 1 is done. The other documents in this folder describe the result. This document gives the order of the work and the proof for each step.

## Goal

The model gets six tools: `read`, `write`, `edit`, `bash`, `tmux` and `lsp`. A user with a Windows machine also gets `powershell`. All other work uses commands in `bash`.

**Decided**: our tools exist only in Codemode, and the extension itself turns Codemode on at the start of a session. The user does not have to set anything. We write no second form for direct calls.

## State of the branch

| Part              | State                                                                                         |
| ----------------- | --------------------------------------------------------------------------------------------- |
| Codemode only     | Done. The first request has 13,400 characters. On `develop` it has 31,500                     |
| `edit`, `write`   | Done for files, also over SSH. Short answers and only new errors. No proof for addresses yet  |
| `lsp`             | Done                                                                                          |
| `bash`            | Done, also `powershell`                                                                       |
| `tmux`            | Done                                                                                          |
| `read`            | Old form, with `views`, `offset`, `limit` and anchors                                         |
| Old tools         | Still registered. Old editing tools are hidden from the catalog, but they serve all addresses |
| `pi-agent-doctor` | Checks programs and gives instructions. It cannot install                                     |

## Who still needs the old tools

An old tool can go only after its last user has a replacement. Calls of 7 days in 380 sessions, direct and in scripts. The count for scripts is a lower limit, because it finds only addresses that are written in the call.

| Address                    | Read  | Search | Write | Replacement                                                                                        |
| -------------------------- | ----- | ------ | ----- | -------------------------------------------------------------------------------------------------- |
| `task://`                  | 1,895 | 210    | 2,475 | `read` and `edit`. This is the largest user, so step 3 must prove it                               |
| `shell:`                   | 1,511 | 81     | 410   | `tmux`, step 2                                                                                     |
| `memory://`                | 739   | 835    | 1,775 | `read` and `edit` for text, step 3. `memory-axi` for actions, step 5                               |
| `herdr:`                   | 325   | 67     | 719   | `hc`, step 4                                                                                       |
| `github:`                  | 581   | 15     | 463   | `read` and `edit` for text, `gh` for actions, step 4                                               |
| `linear:`                  | 427   | 103    | 312   | `read` and `edit` for text, `linear-axi` for actions, step 4                                       |
| `session:` of `pi-compact` | 246   | 306    | 0     | `read` with `filter`                                                                               |
| `computer:`                | 99    | 34     | 27    | Its own tools `computer_read` and others, which exist already. See [Integrations](integrations.md) |

## Steps

Each step is one PR into `modern-axi`, except step 4, which has one PR for each service. The branch works after each step.

### 0. Merge `develop`

Five commits. A trial merge has one conflict, in `CHANGELOG.md`. `linear-axi` moved to its own repository.

### 1. `bash`

- `bash(command, { cwd, timeoutSeconds, background, name, stdin })` returns `{ output, exit_code, session }`. We use the same way to declare a script function as `edit` and `lsp`.
- Lines end with `\n`. An output over the limit throws with the path of the complete file. A command that cannot start throws.
- `stdin` gives a text to the command, also over SSH and in PowerShell, see [Terminals](terminals.md#data-for-a-command).
- `rg` and `ast-grep` 0.51 are at the start of `PATH`. We add `@vscode/ripgrep`.
- `remote_bash` and `remote_powershell` go away as names. `bash` and `powershell` have one form, and `cwd` selects the machine, see [Terminals](terminals.md#other-machines-and-powershell).

Proof: tests with a real terminal for line ends, the limit, a failed start, `stdin` and `PATH`, also from the packed release. Three models repeat the tasks for `rg` and `ast-grep`.

Result on 2026-12-28: done. The packed release gave the correct values on this machine, two Linux and two Windows machines, over SSH and through Core. sol, Haiku and DeepSeek solved four small tasks each with `bash` and `edit`, all correct and without an error from `bash`. The different rights on one Windows machine come from its installation of Core, see [Terminals](terminals.md#the-same-work-on-another-machine).

### 2. `tmux`

- The commands and the rules for waiting are in [Terminals](terminals.md).
- `capture-pane` gives only text. **Decided** on 2026-12-28: there is no picture of the screen.
- `shell:` leaves `read`, `search`, `write`, `insert`, `delete` and `move`.

Proof: the echo rule on Bash, zsh, Python, Node and pdb. Tests for `(Pdb)`, `[y/N]`, a stopped server and a session over SSH. Three models repeat the task with the debugger, now with the real tool.

### 3. `read`, and `edit` for addresses

This step has three pull requests: the answers of `edit` and `write` (done), `read` (done), and the addresses (done, without `registerSource`).

- `read` returns the value itself and accepts `filter` and `map`. `views`, `offset`, `limit`, anchors and PDF go.
- An image that a script returns or gives to `text()` is shown as an image, through the method `toJSON` of the value. Its base64 never reaches the model. The prototype works, see [Coverage](coverage.md#images-need-one-more-rule).
- `read` finds the type of a file from its content. For a file that it cannot show, it names the type and the size, and for video and sound also `watch` and `listen`, if they exist. This replaces `attach`, see [Coverage](coverage.md#attach).
- All tools throw. No tool returns `null` in place of an error.
- `edit` changes the text of an address, such as `task://`. An address that cannot be written gives a short error.
- One interface, `registerSource`, replaces the three interfaces for other extensions, see [Integrations](integrations.md#what-an-address-needs). It has no user yet, so we build it in step 4 with its first source, `github:`. `task://` and `memory://` move to it in step 5.
- `?query=` in an address gives the complete texts that the source selected, and too many results throw, see [Integrations](integrations.md#search-in-services). Each line starts with its address. `task://`, `memory://`, `github:` and `linear:` have it.
- No guide comes by itself. The description of `read` lists the addresses, an address without a target gives a short help, and errors show the correct form, see [Integrations](integrations.md#help-in-place-of-guides).
- **Decided** on 2026-12-28: after an edit, the agent gets one line for each file with the changed lines and the counts, such as `src/a.ts:12 saved, +1 -1`. If nothing changed, the line is `src/a.ts: nothing changed`. After it come only new errors: no hints, and no message about a server that did not start. The checks around `replace` go, see [Risks of edit](edit-risks.md#what-an-agent-needs-after-an-edit).
- **Decided** on 2026-12-28: `write(path, text)` stays as a function in Codemode. It creates a file or replaces all of its text. `edit` changes only files that exist, and another path is an error, see [A separate write](edit-risks.md#a-separate-write).
- The bug that refuses a new file by mistake is repaired, see [E8](edit-risks.md#e8-a-new-file-is-refused-by-mistake).
- In a loop over files, "nothing changed" is a note and not a failure.
- A file that the same script edits and then deletes is not a failure. Today the script ends with `POST_EDIT_FAILED`, because the check after the edit does not find the file. We saw this over SSH on 2026-12-28. Repaired, checked on a Linux and a Windows machine.

Proof: `edit(path, change)` writes exactly `change(await read(path))`, for files, SSH and `task://`. Time for 1 MB and 44 MB, local and over SSH. A callback with an outer variable gives the same result as one without it. Three models use `task://` and `memory://` without a guide.

Result for the addresses on 2026-12-28: done. A script reads, edits and creates tasks, sections, comments, milestones and memory records with `read`, `edit` and `write`. sol, Haiku and DeepSeek solved five tasks each, 14 of 15 correct. Haiku named the line of the word in the complete task and not in its description, after a call of the old `search`. The models opened a guide by themselves in most tasks, because the system prompt lists the guides. No guide came by itself.

### 4. Services as commands

- Linear: `linear-axi` exists. GitHub: `gh`, or `gh-axi`, which agents already use. Their addresses stay for text and call these programs, see [Integrations](integrations.md#text-of-services). The own API clients, logins and tools go away. The old integration for GitHub is removed already, so `github:` is a small new source (**Confirmed** on 2026-12-28).
- State on 2026-12-28: `registerSource`, `github:` and `linear:` are done, and the package `pi-agent-linear` is removed. `websearch-axi` exists, and the package `pi-web-search` is removed. The Herdr integration is removed. Step 4 is complete, except `task://` and `memory://`, which move to `registerSource` in step 5.
- Memory keeps its address. It moves to step 3 and needs an address that gives all records, see [Integrations](integrations.md#memory).
- `herdr:`, `replicate`, `subagent`, `tame`, `park` and `restore`: the complete integration is removed, `hc` replaces it. See [Integrations](integrations.md#agents-of-herdr).
- Web search: a new command in its own repository, see [Integrations](integrations.md#web-search).
- The notices of these extensions stay. They name the command in place of the address.

Proof: each command does the work of the ten most frequent calls of the last 7 days, on real data. Three models use it with only its name.

### 5. Remove the old tools

- `search`, `file_search`, `ast_search`, `outline`, `diagnostics` and `semantic_search`.
- `replace`, `insert`, `delete`, `copy` and `move`. `write` stays in its new form.
- `debug`, `diff`, `undo` and `index_change` (**Decided** on 2026-12-28). 8 calls of `debug`, 2 of `diff` and none of the others in 7 days. Console debuggers work in a terminal, also on Windows, see [Terminals](terminals.md#evidence). `git` does most of the other work. We lose the sessions of VS Code.
- `memory-axi` deletes, renames and searches memory records (**Decided** on 2026-12-28). In all sessions of the user, agents deleted 1,194 records and moved 43.
- The hooks before and after a delete, because they cannot see `rm`, see [Coverage](coverage.md#weaker-than-today).
- `pi-agent-ide/api/standalone`, a copy of the old tools for GitHub and Unity. Unity first gets its own small tools.
- Their code, settings, guides and views in the terminal interface. `edit` and the problems after an edit keep the parts that they use.
- `/semantic-index` puts `colgrep` or the wrapper of `vera` into `PATH`, see [Search](search.md#search-by-meaning).

This is the largest removal: `search` and the syntax tree plugin alone have 12,000 lines without tests.

Proof: type check, lint, the affected tests, and the packed release starts in a real Pi. The catalog of the first request contains six tools.

### 6. Programs and the browser

- `pi-agent-doctor` gets an installer: a list of programs for each extension, a fixed version, a checksum and our own folder. The person sees the progress.
- First `jq`, `ffmpeg`, the PDF commands and Pillow on Linux, then macOS and Windows.
- `agent-browser` comes with the package.

Proof: a clean container without these programs. Pi starts at once, the programs appear, and a model reads one page of a PDF and cuts an image. A second start downloads nothing.

### 7. Move to the new version

- Update `pi-compact`, and the version range in `pi-agent-computer-use`, which then uses its own tools.
- Run the edit benchmark on three models and compare it with `develop`. This is a paid run and needs a separate agreement.
- The user works with the branch as the main Pi. After that we merge it into `develop` as version 2.0, because the public interface for extensions changes.
- Remove the copies and the login data of the experiment from the test machine.

## In each step

- We update the matrix in `benchmarks/tool-capabilities` and run `pnpm check:capabilities`.
- We measure the size of the first request. It must not grow without a reason.
- If models need a guide for a new form, the form is wrong and we change it.
- Everything that works on this machine also works on a machine over SSH, see [Terminals](terminals.md#the-same-work-on-another-machine).

## Decisions that remain

| Question                     | Proposal                                                                      | Step |
| ---------------------------- | ----------------------------------------------------------------------------- | ---- |
| How other extensions connect | A command, an address or own tools, see [Integrations](integrations.md)       | 3, 4 |
| Source of the programs       | One file for each program where a trusted build exists, otherwise conda-forge | 6    |
| Python with Pillow           | An own environment in our folder. The Python of the person does not change    | 6    |
