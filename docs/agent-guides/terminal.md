# Terminal

- `bash` and `powershell` start a command and return its `session`. `tmux` controls that session: `await tmux("help")` lists its commands.
- Run servers, watchers and long builds with `background: true`. A command that hits its timeout keeps running in the background.
- Don't poll. When only waiting is left, end your turn: Pi wakes you when the command ends, or with one notice after two minutes of silence.
- A finished session stays readable with `capture-pane`. `-S -` returns all of its output.
- A failed command can still have done something. Check before retrying.
