# Where the new edit is worse

Measured on 2026-12-28. The user decided all points on the same day.

The question: the old tools contained many protections against mistakes of agents. Which of them do we lose with `edit(path, text => newText)`?

## Summary

- On the benchmark, the new version is not worse. Three models solved all 226 tasks with both versions, and the new version costs 36 to 57% less. See [The benchmark](#the-benchmark).
- Two things are really worse: code inside a JavaScript string (E1), and the long output after a change of many files (E2).
- Four mistakes pass without an error (E3 to E6). Models rarely make them.
- **Decided (2026-12-28):** we add nothing to the JavaScript language. No heredoc, and `replace`, `indexOf` and other standard functions work as in any JavaScript. `edit` and `read` are ordinary functions, as each other tool.

- **Decided (2026-12-28):** after an edit, the agent gets the file, the changed lines and the counts: `src/a.ts:12 saved, +1 -1`.
- **Decided (2026-12-28):** a separate `write` stays, see [A separate write](#a-separate-write).

| Problem                                   | Answer                                                | State       |
| ----------------------------------------- | ----------------------------------------------------- | ----------- |
| E1. Code inside a string                  | Leave it                                              | **Decided** |
| E2. Long output                           | One line for each file with the changed lines         | **Decided** |
| E3 to E5. Silent mistakes                 | The same line shows a wrong place or a missing change | **Decided** |
| E6. `replace` before `edit` finds nothing | `src/a.ts: nothing changed`                           | **Decided** |
| E3 to E6. Our checks around `replace`     | Remove them                                           | **Decided** |
| E7. Special spaces                        | Leave it                                              | **Decided** |
| E8. A new file is refused                 | Repair the bug                                        | **Decided** |
| E9. Commands that change files            | Leave it                                              | **Decided** |

- One old bug refuses a new file by mistake (E8).

## What an agent needs after an edit

The question of the user: does an agent need the changed text after an edit, or only the fact that the edit was saved?

**What agents do by themselves.** In 7 days, agents changed existing files 867 times through `bash` (446 with `sed -i`, 421 with a Python or Node script). A search by patterns sorted the commands, so the numbers are approximate.

| In the same command, after the edit          | Share |
| -------------------------------------------- | ----- |
| Run the program, a test, a compiler, a build | 51%   |
| Look at the place: `grep`, `sed -n`, `cat`   | 20%   |
| `git diff`                                   | 2%    |
| `git diff --stat`                            | 2%    |
| Nothing, or only `git diff --check`          | 25%   |

- About half of the 421 scripts stop with an error (`assert`, `raise`, `throw`) before they write.
- In 49 of 67 test tasks with the new `edit`, the model checked its last edit in the same script. It wrote this check before it could see our text.
- Claude Code answers an edit with one line: "The file ... has been updated successfully. (file state is current in your context, no need to Read it back)". In the Codex sessions on this machine, a script with an edit got `{}` or "Success" with a list of files.

**Test of the output.** Three models, 13 small tasks each, one run for each row. The last row had a second run of 27 tasks: 25 correct.

| Variant                                                              | Answer after an edit           | Correct  | Cost of all tasks |
| -------------------------------------------------------------------- | ------------------------------ | -------- | ----------------- |
| 1. Our `edit`, as now                                                | The changed parts of the files | 36 of 39 | $0.41             |
| 2. Our `edit`                                                        | `src/a.ts: saved, +1 -1`       | 37 of 39 | $0.42             |
| 3. Our `edit`                                                        | Empty                          | 37 of 39 | $0.39             |
| 4. Our `edit` without the checks in `replace` (**decided**)          | `src/a.ts: saved, +1 -1`       | 37 of 39 | $0.34             |
| 5. Pi without our extension: its own `bash`, `read`, `edit`, `write` | The own answer of Pi           | 37 of 39 | $0.22             |

- The form of the output does not change the result. The differences between the first four rows are noise.
- Pi without our extension gave the same result for about half of the cost. Two reasons are visible. Our first request is almost two times larger (6,158 against 3,373 tokens for Haiku), and a part of it is the old tools that we remove later. In tasks that write code, the models wrote 3.5 times fewer tokens, because a direct call needs no JavaScript string.
- In the project with 67 files, the models without our extension mostly used `python`, `node` and `sed` in `bash`.
- These tasks are small and they are in one language. They do not measure formatting, new problems, SSH, or several agents in one file.

**Messages about problems.** The agents got 72 of them. 9 had an error. 40 said that the language server had no free slot, because our tests ran at the same time. 23 had only hints. In two tasks, sol gave a correct answer, then got the message about the slot, and its last answer was only about the slot.

**Test of the line numbers.** We gave three models a finished script that changes a wrong place without an error, and told them to run it as it is. One script had a text that occurs 20 times, the other had an `indexOf` that finds nothing. 18 runs for each answer in this table.

| Answer after an edit       | Noticed the wrong place | The file was correct at the end |
| -------------------------- | ----------------------- | ------------------------------- |
| `src/a.ts:12 saved, +1 -1` | 18 of 18                | 12 of 18                        |
| `src/a.ts: saved, +1 -1`   | 18 of 18                | 14 of 18                        |

- The line numbers do no visible harm and give no measurable gain. The models looked at the file after the script in both variants.
- In 12 more runs for each answer, one run without line numbers did not notice the mistake and said "Done". With line numbers, all 12 noticed it. These runs used the first prototype, so the final files are not counted.
- Sol was correct in all 12 runs, DeepSeek in 11 of 12, Haiku in 3 of 12. Haiku often stopped and asked the user, left an empty line, or repaired a wrong service.
- When the script was only a suggestion, all three models read the file first and repaired the script before they ran it: 12 of 12.
- Six ordinary tasks with the line numbers: 18 of 18 correct.
- The lines must come from the text before this edit and not from the last commit. Our first prototype compared with the commit, and after a second edit it showed the lines of both.

**What the agent gets.** **Decided (2026-12-28).**

| Moment                       | What the agent gets                                                                               |
| ---------------------------- | ------------------------------------------------------------------------------------------------- |
| `edit` could not write       | An exception with one reason. The script stops, the file stays as it was                          |
| `edit` wrote                 | One line for each file: `src/a.ts:12 saved, +1 -1`                                                |
| The function changed nothing | One line: `src/a.ts: nothing changed`. Not an exception, because a loop over many files is normal |
| The edit caused new errors   | The errors. No hints, no message about a server that did not start                                |

The person still sees the diff.

"New" means: we did not name this error to the agent before. We do not check the file before the edit. So the first edit of a file with old errors names these errors one time.

Today we also put our own check around each `replace` in the script. The agent that wrote the prototype added it on 2026-12-27 without an answer of the user to the question W1. **Decided (2026-12-28):** we remove it, because it changes how standard JavaScript works. Without it the result was the same: 37 of 39. In the benchmark, the check for a text that occurs several times never fired.

The cost: `replace` with a text that occurs several times changes the first place without a message, as in all JavaScript.

## A separate write

**Decided (2026-12-28):** `write` stays. It takes a text and writes it to a file.

```js
await write("src/new.ts", code); // src/new.ts saved, +40
```

Why: today `edit` also creates files. We ran `edit("src/typo.txt", (text) => text.replace("a", "b"))` with a path that does not exist. It created an empty file and said "saved".

The rules, also **decided (2026-12-28)**:

- `write` creates missing folders and gives the same short answer as `edit`.
- `write` can replace an existing file. It refuses if the file changed after the agent read it. The `write` of today does this already, and it protects the work of other agents.
- `edit` with a path that does not exist gives an error and creates nothing.
- To move a block into a new file, a script calls `write` and then `edit`. These are two saves and not one.

`write` does not repair E1, because its text is also a JavaScript string. Agents that rewrite a complete file for a small change can still do it. The count in the answer, such as `+400 -398`, shows it.

## E1. Code inside a JavaScript string

All text now goes through a string of the script. A backtick, `${` and a backslash need an escape there. A wrong escape gives no error: the file gets a different text.

Three models created a file, and replaced a function, with 7 lines of difficult TypeScript.

| Variant                         | Exact    | Output tokens of Haiku for one task |
| ------------------------------- | -------- | ----------------------------------- |
| New `edit`                      | 22 of 24 | 3,137                               |
| New `edit` and a heredoc        | 18 of 18 | 888                                 |
| `develop`, one run of each task | 6 of 6   | 845                                 |

- Both failures are from Haiku. One lost the backslash in `\${HOME}`, the other lost the last line break.
- DeepSeek also became cheaper with the heredoc, but its numbers vary much. For sol there is no difference.
- 15 of the 18 runs with the heredoc used it.
- In 7 days, 2,107 of 20,098 direct calls of `write`, `replace` and `insert` had a text with a backtick together with `${` or a backslash.

**Decided (2026-12-28):** no change. We tried a heredoc, as in Bash (`<<'EOF'`). It helps, but it is not JavaScript, and we do not add our own syntax to the language.

## E2. A change of many files prints a part of each file

In a project with 67 files, the text after the edits was 22,000 to 51,000 characters for one task. This was 35% to 82% of all that the model read. If a script changes one file three times, all three states are printed.

**Decided (2026-12-28):** one line for each file, also when there is only one, see [What an agent needs after an edit](#what-an-agent-needs-after-an-edit). The numbers also show a large deletion by mistake: a greedy regular expression that removes 180 lines gives no sign today.

## E3 to E6. Mistakes without an error

**Decided (2026-12-28):** the answer of `edit` shows the changed lines, so the agent can see a wrong place.

**Decided (2026-12-28):** no checks inside `replace` and `indexOf`, because they change how standard JavaScript works.

| Case                                                  | Now                     | Rejected idea                                                     |
| ----------------------------------------------------- | ----------------------- | ----------------------------------------------------------------- |
| E3. One of several texts is missing                   | Saved, with a note      | An error, nothing is written. No message for a regular expression |
| E4. A regular expression without `g` fits many places | Changes the first       | An error, as for a text. Empty matches do not count               |
| E5. `indexOf` or `findIndex` gives -1                 | Writes at a wrong place | A note with the text that was not found                           |
| E6. `replace` in a part of the file or before `edit`  | No check                | The same checks for each text of several lines in the script      |

How often:

- In the benchmark, 148 of 151 functions with an index checked it by themselves.
- In 7 days, 139 of 549 scripts of agents that computed a file and used an index had no check that our search could see. This does not mean 139 mistakes.
- The old tools refused 24 direct calls because of several matches and 53 because of a missing text, of about 17,600 direct calls.
- We expected lost backslashes such as `"\d"`. Only 2 of 10,941 scripts had one.
- One script with regular expressions for many files got 53 notes about a missing match. All were useless.

## E7. Special spaces and quotes

**Decided (2026-12-28):** no change. The agent sees `nothing changed` and looks at the file.

The old tools found a text also when the file had a special space or typographic quotes. The new `edit` only says that nothing changed. Three models changed a Russian text with such characters and CRLF. Sol and DeepSeek were exact in all 5 runs. Haiku lost some of the characters in 3 of 5 runs, in 2 of them although it got a hint about the difference. With the own `edit` of Pi, it lost them in 2 of 2 runs.

## E8. A new file is refused by mistake

**Decided (2026-12-28):** we repair this bug in step 3 of the [plan](plan.md). A file is recognized by its path and its inode.

`edit(path, () => text)` can answer "The file changed after you read it" for a file that nobody read. Linux gives the inode of a replaced file to the next new file, and our memory of read files uses the inode as a key. Reproduced with 40 new files: the one with the old inode was refused, another one was saved. `write` in `develop` uses the same check.

## E9. Commands that change files

**Decided (2026-12-28):** no change.

`sed`, `python` and `ast-grep -U` change files without a format, without new problems and without a list of changes. This is the same today. In 24 tasks with the new tools, no run changed a file in this way.

## Not worse

We ran 23 mistakes in the real `edit`. It refused and wrote nothing for a forgotten `return` and for `match` without a result. CRLF and the BOM stay. If another agent changes the file at the same time, the function runs again. An old rename is refused.

## The benchmark

Measured on 2026-12-29: `develop` at `209f8be4` against `modern-axi` at `de448a65`. Each model did each of the 226 tasks one time with each version. All 1356 runs passed. The first number is `develop`, the second is the new version.

| Model                     | Solved at the first attempt | Cost         | Sum of the task times | Model requests | Failed calls |
| ------------------------- | --------------------------- | ------------ | --------------------- | -------------- | ------------ |
| gpt-6.2-sol, low          | 225, 226                    | $2.88, $1.33 | 4678 s, 3306 s        | 632, 512       | 56, 18       |
| claude-haiku-5-5, medium  | 224, 226                    | $0.50, $0.22 | 4854 s, 2938 s        | 896, 672       | 57, 10       |
| deepseek-v4.1-flash, high | 225, 225                    | $0.33, $0.22 | 6400 s, 4298 s        | 966, 864       | 25, 27       |

- Most of the difference in cost comes from the input: the first request is smaller, and there are fewer requests.
- DeepSeek changed files through Bash 57 times with the new version and 35 times with `develop`. Haiku did it 0 times and 50 times, Sol 15 times and 0 times.
- The tasks are mechanical edits with exact instructions, most in one file and some in up to about 100 files. They do not measure how well a model solves a problem, long work, terminals or language servers.
