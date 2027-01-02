# Terminal

- `bash` and `powershell` start a command and return its `session`. `tmux` controls that session: `await tmux("help")` lists its commands.
- Run servers, watchers and long builds with `background: true`. A command that hits its timeout keeps running in the background.
- Don't poll. When only waiting is left, end your turn: you get a message when the command ends, or one notice after two minutes of silence. If the description of your tool says that nothing wakes you, wait in a script instead: ``await tmux(`wait-for-exit -t ${session}`)``.
- To hear of a line while the command runs, such as an error of a server, ask for it and end your turn: ``await tmux(`wake-on-text -t ${session} -E 'ERROR|WARN'`)``. Lines that come together are one message, and a command that prints them all the time gives messages at longer intervals. `wake-on-text -t SESSION` without a text ends them.
- A finished session stays readable with `capture-pane`. `-S -` returns all of its output.
- A failed command can still have done something. Check before retrying.
