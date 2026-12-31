# Terminals: bash starts, tmux controls

Status: **Decided** on 2026-12-27 for the interface and the commands. `bash` and `powershell` have this form since 2026-12-28, and `tmux` too.

## Principle

Models know tmux. We give them a tool with the name and the commands of tmux, and we add the one thing that tmux does not have: a good way to wait.

`bash` starts a command and returns its session. `tmux` controls that session. Both exist only inside Codemode, as the other tools of Pi Agent IDE.

```js
const { session } = await bash("npm run dev", { background: true });
text(await tmux(`wait-for-text -t ${session} -E 'ready|Error'`));
await tmux(`send-keys -t ${session} C-c`);
await tmux(`wait-for-exit -t ${session}`);
```

This example is part of the description of the tool. It shows that the agent passes the session from `bash` and does not invent a name.

## Form of bash

**Decided** on 2026-12-27: `bash(command, { cwd, timeoutSeconds, background, name, stdin })` returns `{ output, exit_code, session }`.

- The command comes first. `cols` and `rows` go away, because about 1% of the calls use them.
- Output and errors stay together, as in a terminal. An agent that needs them apart adds `2>err.log` to the command.
- A command with an exit code other than 0 is a result and not an error. `rg` gives 1 when it finds nothing.
- Lines end with `\n`. An output over the limit of 1 MiB throws, see [Search](search.md#requirements). The error gives the exit code and the path of the complete log.
- A command that a signal ended has the exit code 128 plus the number of the signal, as in a shell.
- The usual form of a tool, `tools.bash({ command })`, does the same.

### Data for a command

**Decided** on 2026-12-28: `stdin` gives a text to the command. A script can then search any text with `rg`, or process it with `jq` or Python, without a temporary file.

```js
const task = await read("task://ABC-1/state");
const hits = await bash("rg -n -C2 timeout", { stdin: task });
```

- The text goes to the complete command line, so `cd app && rg timeout` and `rg timeout | wc -l` work too.
- The output still comes from a real terminal. The input does not, so `tmux send-keys` cannot reach a program that got `stdin`.
- `powershell` and a command on another machine accept `stdin` too.

We checked the principle on 2026-12-28 with all records of the memory of the user, 2.7 million characters. `rg` found the correct line in 30 ms. A command that ignores the text or stops early ended normally.

We checked the built version on the same day on two Linux and two Windows machines, over SSH and through Core. `stdin` arrives complete, a program sees a terminal for its output, and no file stays. In PowerShell the text is in `$input`, and programs such as `findstr` read it too.

We also described the tool to three models without this option and asked for its name. All nine answers were `stdin`.

### Other machines and PowerShell

**Decided** on 2026-12-28. There are two shells and one form: `bash(command, options)` and `powershell(command, options)`. `cwd` says where the command runs. The names `remote_bash` and `remote_powershell` go away.

```js
await bash("make test", { cwd: "ssh://build/home/me/app" });
await powershell("Get-Process | Select -First 5", { cwd: "ssh://windows/C:/app" });
```

- `powershell` appears only on Windows, or if the user has a Windows machine in the SSH settings. Without such a machine the model never sees it.
- The wrong shell for a machine gives a short error that names the other one.
- `ssh` inside `bash` still works. We do not forbid it and do not need a guide for it.

We keep our own way because agents use it, and because it does more than `ssh` in `bash`. In 7 days and 381 sessions, agents ran about 2,200 commands with `bash` on another machine, about 340 with `remote_powershell` and about 170 with `ssh` in `bash`. The first number comes from at least 125 sessions.

| Check of 2026-12-28                       | `cwd: "ssh://..."`        | `ssh` in `bash`                                               |
| ----------------------------------------- | ------------------------- | ------------------------------------------------------------- |
| Time of a short command, Linux            | 0.1 to 0.2 seconds        | 0.8 to 0.9 seconds, because each call connects again          |
| PowerShell with `$_` and quotes           | Correct                   | `$_` was lost in double quotes. Text through stdin is correct |
| Exit code 3 of a PowerShell script        | 3                         | 1, when the script came through stdin                         |
| The command after `delete` of the session | Stopped on the other side | Not tested                                                    |

A setting of `ssh` that keeps the connection open also removes the difference in time, but the user must set it, and we did not test it.

### The same work on another machine

**Decided** on 2026-12-28: what works over SSH today keeps working. This is a requirement for each step of the plan.

| Work                                                         | On another machine                                         |
| ------------------------------------------------------------ | ---------------------------------------------------------- |
| Read, create and change a file                               | `read` and `edit` with `ssh://...`                         |
| Commands, search, Git, delete and move                       | `bash` or `powershell` with `cwd: "ssh://..."`             |
| Terminals and debuggers                                      | `tmux`, as for a local terminal                            |
| Definitions, references, renames, and problems after an edit | `lsp` and `edit`. The language server runs on that machine |
| Copy a file between two machines                             | `scp` in `bash`. For text also `read` and `edit`           |

The programs must exist on that machine, as today. Python 3 is necessary for the connection, and `rg`, `ast-grep` and the language servers for their work. Pi Agent IDE has never installed them there and does not start to do so. `/agent-ide-doctor ssh://...` shows what is missing and stays.

Check on 2026-12-28:

- All six machines in the SSH settings of the user have `rg`, `ast-grep`, `jq`, Git and Node. Only one of them has `pdftotext`.
- claude-haiku-5-5 created, changed and read a file with `edit` and `read` on Linux and on Windows, and found its text with `rg` there. It did this with one script for each machine. The branch still has the old form of `read` and `bash`.
- On one Windows machine, `edit` wrote into a folder for administrators, but PowerShell in our terminal could not delete the file. The cause: `edit` goes through SSH, which gives administrator rights there. The terminal goes through Herdr Core, which runs on that machine with ordinary rights. This is a property of that installation of Core. Without Core, both go through SSH and have the same rights. We change nothing for it. Text for `stdin` is written so that a command with ordinary rights can read it.

`tmux` works over SSH: a script typed text into a command on another Linux machine, waited for the answer and took the exit code. Git and other programs start no pager there. Not checked: `lsp` and `scp` from the new form, and `tmux` on a Windows machine.

## Form of tmux

- `tmux(command: string): Promise<string>`. The command is one string, as in `bash`.
- We divide the string into words and obey quotes. No shell reads it, so `(Pdb)` needs no quotes.
- One call runs one command. A `|` or `&&` outside quotes is an error that says so. A chain is several lines of JavaScript.
- The tool runs inside Pi and controls our own terminals. It does not need tmux on the machine. A terminal over SSH or in PowerShell therefore gets the same commands.
- A real `tmux` inside `bash` stays available and is not connected to this tool.
- A failed command throws an ordinary error.

## Commands

| Command                         | Result                                                                                |
| ------------------------------- | ------------------------------------------------------------------------------------- |
| `send-keys -t 7 'text' Enter`   | Sends text and named keys, such as `C-c`                                              |
| `capture-pane -p -t 7`          | Returns the screen. With `-S -`, it returns all output                                |
| `wait-for-text -t 7 TEXT`       | Waits for text in the new output and returns the new output. Our addition             |
| `wake-on-text -t 7 TEXT`        | Returns at once. Each new line with the text wakes the agent later. Our addition      |
| `wait-for-silence -t 7 SECONDS` | Waits until the output stops for this time and returns the new output. Our addition   |
| `wait-for-exit -t 7`            | Waits until the command ends and returns its exit code. Our addition                  |
| `kill-session -t 7`             | Stops the command. It does not fail if the command already ended                      |
| `list-sessions`                 | Shows each session, its command, its state, its exit code and the time without output |
| `help`                          | Shows these commands                                                                  |

`-t` accepts the number or the name of a session. If `-t` is missing and only one session runs, the tool uses that session. If there are more, the error lists them.

A session is a number, such as `7`. The numbers continue after a restart of Pi, so an old number never means a new session. A new command can take the name of a command that ended. The old session then answers to its number.

Each other command is an error that lists the available commands. Windows, panes, layouts, buffers and settings of tmux are not supported. `new-session` is not necessary, because `bash` starts all sessions.

## Rules for waiting

- **New output** starts at the last `send-keys` or after the last text that a wait found, whichever is later. An old `(Pdb)` prompt therefore does not end a new wait. It also works when the script starts the wait before it sends the keys.
- **The echo does not count.** After `send-keys 'make; echo DONE' Enter`, the word `DONE` in the echo of the command is not a match. Some programs draw the whole prompt again after each letter, for example `node inspect`. The rule therefore compares the lines of the screen and not the raw output.
- **The text is exact by default.** Prompts are full of special characters: as a regular expression, `[y/N]` matches one letter, and `app.py(5)` does not match itself. `-E` selects a regular expression, as in `grep`. `^` and `$` match at each line.
- If an exact text did not appear but matches as a regular expression, the error tells the agent to add `-E`.
- **The wait for text ends when the command ends.** If the text did not appear, the error contains the exit code and the last lines.
- All times are in seconds. `wait-for-silence` with a time that does not fit into the limit is an error at once, because models sometimes write milliseconds.
- `-T SECONDS` sets the limit. The default is the same as in `bash`. After the limit, the error contains the current screen.

## Messages about lines

**Decided** on 2026-12-31: `wake-on-text` wakes the agent at each new line with a text, while the command runs on. It takes the place of Monitor of Claude Code, which that agent removes when its own shell is off.

- It is a command of `tmux`, so it works for each shell and machine, and for a command that runs already.
- The text and `-E` mean the same as in `wait-for-text`. A line counts if the agent does not know it yet: it came after the last `send-keys`, the last text that a wait found and the last message about lines. Unlike there, the echo of typed text counts.
- Lines within half a second are one message. The next message comes after 5 seconds or later. While the lines go on, this time doubles each time, up to 5 minutes, and a quiet time resets it. Each message counts all its lines and shows the last 2,000 characters.
- A session has one text. A new one replaces it, no text ends the messages, and they end with the command.
- The messages do not continue when a new process takes over the terminals from Core.

## What stays

- Pi wakes the agent when a background command ends, and reminds it when a command is silent for a long time.
- A finished terminal stays readable.
- The user sees the same terminals as today.

## What this removes

- The picture of the screen. **Decided** on 2026-12-28: `capture-pane` gives the text, and this is enough. Agents used the picture in 29 of 1,380 direct reads.
- The addresses `shell:` in `read`, `search`, `write`, `insert`, `delete` and `move`. JavaScript can search the string from `capture-pane`.
- The frames of a terminal over time. Agents used them 3 times in 7 days.

## Evidence

**Sessions.** In 7 days and 367 sessions, agents started about 1,500 background commands, read terminals about 1,900 times and sent input only about 120 times. Ctrl+C was 39 of the 65 direct key inputs. About 2,000 of 16,000 direct `bash` commands contained `sleep`.

**Models.** gpt-6.2-sol, claude-haiku-5-5 and deepseek-v4.1-flash wrote a script for one task: set a breakpoint in pdb, print a variable, stop the program. A test version of both functions ran each script. It had the form above, but only `wait-for-text` with exact text.

| Case                                                        | Correct |
| ----------------------------------------------------------- | ------- |
| The script starts pdb with `bash`                           | 9 of 9  |
| An earlier script started pdb, and only the number is known | 8 of 9  |

No script invented a session, wrote its own wait loop or used `sleep`. In the one failure, the model passed the regular expression `^TOTAL_READ_DONE` as text.

**Debuggers on Windows.** We ran console debuggers on Windows 11 on 2026-12-28, in our terminals over SSH with PowerShell. Each one stopped at a breakpoint and showed the correct values of variables.

| Debugger       | Language   | Result                                                                                                                                           |
| -------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| pdb            | Python     | Works                                                                                                                                            |
| `node inspect` | JavaScript | Works. It draws the prompt again after each letter                                                                                               |
| lldb           | Rust       | Works. It warns that it shows Rust variables only in part. The same program debugs C and C++                                                     |
| `netcoredbg`   | C#         | Works with the full path of `dotnet`. With only `dotnet`, `run` did nothing and gave no error. Checked with prepared input, not letter by letter |

Not tested: Delve, cdb, a Pi that runs on Windows itself, and a connection to a running program such as Unity.

**The real tool.** On 2026-12-28 the same three models did three tasks in a real Pi with the finished `tmux`. All 9 results were correct. Each cell shows the number of calls that the model made.

| Task                                                          | Sol | Haiku | DeepSeek |
| ------------------------------------------------------------- | --- | ----- | -------- |
| Stop in pdb and report two variables                          | 2   | 9     | 3        |
| Stop in `node inspect` and report a variable                  | 3   | 10    | 8        |
| Start a server, wait for it, request a page, stop it with C-c | 3   | 2     | 2        |

The many calls for `node inspect` have two causes. The models ran at the same time and used the same debugger port, which is a fault of the test. The first attempt also gave the debugger a prepared input, and `node inspect` does not end when its input ends. DeepSeek wrote the time for `wait-for-silence` in milliseconds. This is an error now.

Limits of the tests with models: full-screen programs, SSH and Windows were not tested. Each task ran once for each model.

## Open questions

1. **Debug sessions.** A console debugger, such as pdb, gdb or lldb, works in a terminal. It also works on Windows, see [Evidence](#evidence). We would lose the sessions of VS Code and the languages without a console debugger.
2. **Echo in zsh.** The rule works in Bash, Python, pdb and `node inspect`, also for a line that is longer than the terminal and for keys that arrive before the prompt. The test for zsh exists, but zsh was not installed on the machine of the test.
