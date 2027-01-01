# Search: rg in bash

Status: **Decided** on 2026-12-27, implemented on 2026-12-28.

## Decision

`search`, `file_search` and `ast_search` are gone. The agent runs commands in `bash`:

```js
await bash("rg -n -g '!*.test.ts' 'timeout:\\s*[0-9]{4,}' src"); // text
await bash("rg --files -g '*.test.ts' src"); // files
await bash("ast-grep run -p 'fetchUser($A, $B)' -l ts src"); // structure of code
```

The agent selects the command. `grep` and `find` are as good as `rg` when they do the work.

For an address that `read` supports, such as a web page or `docs:`, the agent uses `read` with `filter`, see [Read](read.md).

## Search by meaning

**Decided** on 2026-12-28: `semantic_search` goes away. The command `/semantic-index` stays. After a person builds the index, the agent searches with the program of the selected engine:

```js
await bash('colgrep "remove inherited settings of the search engine"');
```

- When the project has an index, `bash` has the program in `PATH`, and one line tells the agent that the index exists and which command searches it.
- Without an index the agent gets neither. ColGREP builds a missing index at the first search, and this can take minutes.
- ColGREP, the default engine, updates its index at each search. It needs no wrapper.
- Vera does not update its index. No agent in the test did it. The program in `PATH` is a wrapper that updates the index first. It also sets our environment, which keeps the code on the machine.

## Why

- Models know `rg`, `grep` and `find`. `search` has its own query language and eight parameters.
- An earlier decision kept `search` because PowerShell 5.1 breaks double quotes in the arguments of `rg`. In 7 days, 23 of 17,092 direct calls searched on Windows over SSH. This is too rare to keep a tool for it.
- The same reason kept `ast_search`. Agents used it 22 times in 7 days.
- We also expected errors with quotes and backslashes inside a JavaScript string. The test below did not show them.

## What we lose

- Suggestions of similar names when nothing was found.
- `file_search` by letters in order, such as `apicl` for `api-client.ts`. 6% of its direct calls used a pattern without a glob.
- One way to search on Windows over SSH that does not depend on quotes.

## Requirements

- `rg` and `ast-grep` come with our package, so the user installs nothing. `@ast-grep/cli` is a dependency already, but we must update it. We add `@vscode/ripgrep`, which has 6 MB on Linux. Both work after an install without install scripts.
- Pi also downloads `rg` and `fd` into its own folder when its terminal interface starts. We did not find this download for the other modes, so we do not depend on it.
- Our `bash` puts these programs at the start of `PATH`, so that every agent gets the version that we tested. The newest `ast-grep` matters: models write `ast-grep run --kind`, and 0.42 does not know this option. 0.51 does.
- **Decided** on 2026-12-27: `bash` ends lines with `\n`. Today it gives `\r\n`, so `output.split("\n")` leaves `\r` at the end of each path, and the next `read` or `edit` fails. The tests below used `\n`.
- **Decided** on 2026-12-27: when the output does not fit the limit of `bash`, about 1 million characters, the call throws. The error has the path of the file with the complete output. Today `bash` cuts the middle and sets `truncated`, and a script that does not check this field takes the result as complete.
- A machine over SSH needs its own `rg` and `ast-grep`. This is also true for the tools of today.

## Records of services

`rg` cannot search all records of `memory://`, all tasks or all agents of `herdr:`. This was 7% of the direct calls.

**Decided** on 2026-12-28: memory keeps its address. A script searches all records in the text of one address, see [Integrations](integrations.md#memory). For tasks, Linear and GitHub, `?query=` in the address selects the texts, see [Integrations](integrations.md#search-in-services). For agents, `circus read` gives the conversation of one agent, and `rg` searches it. A search over all agents does not exist in `circus`.

## Measured

**Where agents search.** 17,092 direct calls in 7 days: 83% local files, 3% files over SSH, 14% other addresses.

**Text.** Three models wrote scripts, three times for each task. One variant had only `bash`, the other had a new `search(string | RegExp, path)` that returns an array. We ran the scripts on a small project.

| Task                                        | `rg` in `bash` | New `search` |
| ------------------------------------------- | -------------- | ------------ |
| A regular expression, without test files    | 9 of 9         | 9 of 9       |
| Exact code with both quotes, `$` and `\|\|` | 9 of 9         | 9 of 9       |
| Count the calls in each file, as JSON       | 8 of 9         | 8 of 9       |
| Is a function still used? It is not         | 9 of 9         | 9 of 9       |

Both failures ended with an error and not with a wrong answer. One script combined `--json` with `--count-matches`. One answer was not a script.

**Files.** The same models had only `bash` and `read`, three times for each task.

| Task                                             | Correct |
| ------------------------------------------------ | ------- |
| All test files, one with a space in its name     | 9 of 9  |
| A file by a part of its name, in any letter case | 9 of 9  |
| A hidden file                                    | 9 of 9  |
| A file that Git ignores                          | 9 of 9  |
| One field of every `package.json`                | 9 of 9  |

35 scripts used `find` and 10 used `rg --files`.

**Structure of code.** The same models wrote `ast-grep` commands, three times for each task.

| Task                                                             | Correct |
| ---------------------------------------------------------------- | ------- |
| Calls with exactly two arguments, not in comments, on some lines | 9 of 9  |
| Calls of an `async` function without `await`                     | 9 of 9  |

**Search by meaning.** Three models got two questions about `src` of this project, one run each, with only `bash` and `read`. An example: find the code that notices that an agent replaced a whole file without a look at its old text.

| What the agent had                    | Correct | Time        | Time to index 997 files |
| ------------------------------------- | ------- | ----------- | ----------------------- |
| `colgrep`, named in the request       | 5 of 6  | 10 to 56 s  | 6 minutes               |
| `vera` in `PATH`, not named           | 5 of 6  | 21 to 57 s  | 8 s                     |
| Only the directory `.vera`            | 5 of 6  | 79 to 337 s | 8 s                     |
| No index, the agent used `rg`, `grep` | 5 of 6  | 8 to 31 s   | none                    |

- The first question has two correct places: the check of `edit` and the check of the old tools. We count both.
- Haiku failed the second question in all four rows. With `vera` it named a wrong place. In the other three rows it said that it found nothing.
- With `colgrep`, all three models also searched by text.
- The test is small. It shows that agents can use the commands. It does not show that search by meaning finds more than `rg`.

**Without a search program.** `read` of 898 files and a `RegExp` in the sandbox took 63 to 73 seconds with the tools of today. `rg` in `bash` took 0.5 to 1 second, and `search` 0.3 to 0.4 seconds. All three found the same lines.
