# Search: rg in bash

Status: **Decided** on 2026-12-27. Nothing here is implemented.

## Decision

`search` and `file_search` go away. The agent runs commands in `bash`:

```js
await bash("rg -n -g '!*.test.ts' 'timeout:\\s*[0-9]{4,}' src"); // text
await bash("rg --files -g '*.test.ts' src"); // files
```

The agent selects the command. `grep` and `find` are as good as `rg` when they do the work.

For an address that `read` supports, such as a web page or `docs:`, the agent uses `read` with `filter`, see [Read](read.md).

## Why

- Models know `rg`, `grep` and `find`. `search` has its own query language and eight parameters.
- An earlier decision kept `search` because PowerShell 5.1 breaks double quotes in the arguments of `rg`. In 7 days, 23 of 17,092 direct calls searched on Windows over SSH. This is too rare to keep a tool for it.
- We also expected errors with quotes and backslashes inside a JavaScript string. The test below did not show them.

## What we lose

- Suggestions of similar names when nothing was found.
- `file_search` by letters in order, such as `apicl` for `api-client.ts`. 6% of its direct calls used a pattern without a glob.
- One way to search on Windows over SSH that does not depend on quotes.

## Requirements

- `rg` must be on the machine. Pi downloads `rg` and `fd` into its own folder when its terminal interface starts. We did not find this download for the other modes. There we need a check at the start with a clear message.
- The folder with these programs must be in the `PATH` of our `bash`.
- `bash` must end lines with `\n`. Today it gives `\r\n`, so `output.split("\n")` leaves `\r` at the end of each path, and the next `read` or `edit` fails. The tests below used `\n`.
- A machine over SSH needs its own `rg`. This is also true for `search` today.

## Open questions

1. **All records of a service.** `rg` cannot search all records of `memory://`, all tasks or all agents of `herdr:`. This was 7% of the direct calls. The extensions that own these addresses must offer it.
2. **Long output.** `bash` gives a script about 1 million characters. From a longer output it cuts the middle and sets `truncated`. A script that does not check this field takes the result as complete. Decide if this must be an error.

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

**Without a search program.** `read` of 898 files and a `RegExp` in the sandbox took 63 to 73 seconds with the tools of today. `rg` in `bash` took 0.5 to 1 second, and `search` 0.3 to 0.4 seconds. All three found the same lines.
