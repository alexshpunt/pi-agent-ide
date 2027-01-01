# Tool tasks for real models

A model gets an ordinary task and the tools of this checkout, without a hint how to use them. The runner checks the files at the end and prints the calls, the failed calls, the output tokens, the cost and the time.

A miss or a failed call shows where the tools surprise a model. The numbers do not rank models.

```bash
pnpm validate:tools:models --model openai-codex/gpt-6.2-sol:low --model anthropic/claude-haiku-5-5:medium
pnpm validate:tools:models --model anthropic/claude-haiku-5-5:medium --task edit,terminal --keep
```

- The runs cost money. Ask the owner of the account before you start them.
- The model works in a temporary folder, but its commands run on this machine with your rights and with your Pi login.
- `--keep` leaves the folder with the files and the session, and prints its path.
- Do not commit the results.

When you change what a tool accepts or returns, run the tasks that use it. When a model meets a new surprise, add a small task to `tasks.ts`. A test proves that no task is solved before the model works.

The tasks do not cover SSH, Windows, `linear:`, `github:` and the addresses of other extensions.
