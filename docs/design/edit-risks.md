# Where the new edit is worse

Status: open. Measured on 2026-12-28, for a discussion with the user.

The question: the old tools contained many protections against mistakes of agents. Which of them do we lose with `edit(path, text => newText)`?

## Summary

- On the benchmark, the new `edit` is not worse. Sol solved 226 of 226 tasks with both versions. Haiku and DeepSeek solved 41 of 41 with the new version.
- Two things are really worse: code inside a JavaScript string (E1), and the long output after a change of many files (E2).
- Four mistakes pass without an error (E3 to E6). Models rarely make them, but `edit` can see them.
- One old bug refuses a new file by mistake (E8).

## What an agent needs after an edit

Status: open. Measured on 2026-12-28.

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

| What the agent sees after `edit`                                  | Correct  | Cost of all tasks |
| ----------------------------------------------------------------- | -------- | ----------------- |
| The final text of each place, as now                              | 36 of 39 | $0.41             |
| One line for each file, `src/a.ts: saved, +1 -1`                  | 37 of 39 | $0.42             |
| Nothing                                                           | 37 of 39 | $0.39             |
| One line, and `edit` does not change the script of the agent      | 37 of 39 | $0.34             |
| Pi without our extension: its own `bash`, `read`, `edit`, `write` | 37 of 39 | $0.22             |

- The form of the output does not change the result. The differences between the first four rows are noise.
- Pi without our extension gave the same result for about half of the cost. Two reasons are visible. Our first request is almost two times larger (6,158 against 3,373 tokens for Haiku), and a part of it is the old tools that we remove later. In tasks that write code, the models wrote 3.5 times fewer tokens, because a direct call needs no JavaScript string.
- In the project with 67 files, the models without our extension mostly used `python`, `node` and `sed` in `bash`.
- These tasks are small and they are in one language. They do not measure formatting, new problems, SSH, or several agents in one file.

**Messages about problems.** The agents got 72 of them. 9 had an error. 40 said that the language server had no free slot, because our tests ran at the same time. 23 had only hints. In two tasks, sol gave a correct answer, then got the message about the slot, and its last answer was only about the slot.

**Proposal**

| Moment                       | What the agent gets                                                                               |
| ---------------------------- | ------------------------------------------------------------------------------------------------- |
| `edit` could not write       | An exception with one reason. The script stops, the file stays as it was                          |
| `edit` wrote                 | One line for each file: `src/a.ts: saved, +1 -1`                                                  |
| The function changed nothing | One line: `src/a.ts: nothing changed`. Not an exception, because a loop over many files is normal |
| The edit caused new errors   | The errors. No hints, no message about a server that did not start                                |

The person still sees the diff. `edit` knows all this from the old and the new text, so it does not need to change the script of the agent.

**What changes the script today.** Before a script runs, we add the functions `edit` and `read`, because a JavaScript function cannot leave the sandbox. We also put our own code around each `replace` in the script, to see what it found. Without the second part the result was the same: 37 of 39. Proposal: remove it, and do not build E3 to E6 or the heredoc.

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

Idea: a heredoc, as in Bash. Before the script runs, our extension changes it to an ordinary string. The prototype has 10 lines.

```js
const code = <<'EOF'
return [`\${HOME}`, String.raw`\d+\n`];
EOF
await edit("a.ts", () => code);
```

Cost: one sentence in the prompt, and the script is no longer plain JavaScript. A line that is equal to the end mark ends the text too early, as in Bash.

This changes the script of the agent before it runs, so it is against the principle that we do not do this. In the later test, direct calls of the own `edit` and `write` of Pi gave an exact text in 12 of 12 tasks.

Other ways: a direct tool `write` (against the decision that our tools exist only in Codemode), or no change.

## E2. A change of many files prints a part of each file

In a project with 67 files, the text after the edits was 22,000 to 51,000 characters for one task. This was 35% to 82% of all that the model read. If a script changes one file three times, all three states are printed.

Idea: one line for each file, also when there is only one, see [What an agent needs after an edit](#what-an-agent-needs-after-an-edit). The numbers also show a large deletion by mistake: a greedy regular expression that removes 180 lines gives no sign today.

## E3 to E6. Mistakes without an error

The ideas in this table need our code inside the script of the agent. The test above showed no gain from it, so the proposal is not to build them.

| Case                                                  | Now                     | Idea                                                              |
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

The old tools found a text also when the file had a special space or typographic quotes. The new `edit` shows the difference, and the model repeats the call. Three models changed a Russian text with such characters and CRLF. All results were exact in both versions.

## E8. A new file is refused by mistake

`edit(path, () => text)` can answer "The file changed after you read it" for a file that nobody read. Linux gives the inode of a replaced file to the next new file, and our memory of read files uses the inode as a key. Reproduced with 40 new files: the one with the old inode was refused, another one was saved. `write` in `develop` uses the same check.

## E9. Commands that change files

`sed`, `python` and `ast-grep -U` change files without a format, without new problems and without a list of changes. This is the same today. In 24 tasks with the new tools, no run changed a file in this way.

## Not worse

We ran 23 mistakes in the real `edit`. It refused and wrote nothing for: a text that occurs several times, `$&` in the new text, a forgotten `return`, and `match` without a result. CRLF and the BOM stay. If another agent changes the file at the same time, the function runs again. An old rename is refused.
