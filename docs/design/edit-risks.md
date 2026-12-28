# Where the new edit is worse

Status: open. Measured on 2026-12-28, for a discussion with the user.

The question: the old tools contained many protections against mistakes of agents. Which of them do we lose with `edit(path, text => newText)`?

## Summary

- On the benchmark, the new `edit` is not worse. Sol solved 226 of 226 tasks with both versions. Haiku and DeepSeek solved 41 of 41 with the new version.
- Two things are really worse: code inside a JavaScript string (E1), and the long output after a change of many files (E2).
- Four mistakes pass without an error (E3 to E6). Models rarely make them, but `edit` can see them.
- One old bug refuses a new file by mistake (E8).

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

Other ways: a direct tool `write` (against the decision that our tools exist only in Codemode), or no change.

## E2. A change of many files prints a part of each file

In a project with 67 files, the text after the edits was 22,000 to 51,000 characters for one task. This was 35% to 82% of all that the model read. If a script changes one file three times, all three states are printed.

Idea: show the code only for a few files. For more files, show one line for each, such as `src/a.ts +1 -1`, and the new problems. The numbers also show a large deletion by mistake: a greedy regular expression that removes 180 lines gives no sign today.

## E3 to E6. Mistakes without an error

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
