# Task memory

Task memory is the persistent memory of your work on a task: named Markdown sections, such as State, Findings, Deviations and Verification, and an append-only milestone log. The project's config chooses where it is stored:

- **Supabase** (the default): saving makes no Linear request. A scheduled job mirrors changed sections and new milestones to the Linear issue's comments every 30 minutes, and the issue gets a link to its task memory. The mirror is one-way: edits to mirror comments in Linear are overwritten. Read the user's own comments in Linear as usual.
- **A local folder**: Markdown files outside the project, with every version kept. Nothing is mirrored anywhere, and the task needs no Linear issue: its identifier is any `PREFIX-<number>`, such as `APP-12`.
- **Circus**: with the setting `circusTasks`, a task that is in Circus is read and saved there. It has only the sections `state`, `findings`, `deviations` and `verification`, no history and nothing to mirror. Milestones and comments are lines in its log. Its statuses are Backlog, Next, In Progress, Done and Canceled. For the steps of your work and all else of such a task, use `circus tasks` and `circus todo`.

The addresses, editing and errors below are the same for all.

When the project's config selects a task provider (`providers.tasks`: a local folder or Linear, or the global `linearProjectTasks` opt-in for a `.linear-project` binding), the task has a card too: title, status, labels, assignee, description and comments. See Task card. Without a task provider, `task://` shows task memory only.

## Addresses

The task identifier is case-insensitive; results use upper case.

- `task://LPT-12`: overview of the task's sections and their versions, the latest milestones and, with Supabase, the mirror status and last sync.
- `task://LPT-12/<section>`: the section body, Markdown without a heading. Section names are lower case: letters, digits and `-`, starting with a letter, such as `state`, `findings`, `deviations` or `verification`. A section that does not exist reads as empty text.
- `task://LPT-12/<section>/history`: the section's versions, newest first. `task://LPT-12/<section>/v3` reads version 3; old versions are read-only.
- `task://LPT-12/milestones`: the milestone log, oldest first.
- `task://LPT-12/milestones/new`: write the text of one milestone here to add it.
- `task://LPT-12/sync`: write any text, even empty, to mirror the task's pending changes to Linear now. With a local folder there is nothing to mirror, and the write only says so.

## Task card

With a task provider, `task://LPT-12` starts with the card, then the memory overview and the latest comments. The names `title`, `status`, `labels`, `assignee`, `description`, `comments`, `milestones`, `sync` and `history` belong to the card and the log, so a memory section cannot use them.

- `task://LPT-12/title`, `status`, `labels`, `assignee` and `description`: one field as a file. `write` the new value; `labels` takes one label per line; an empty `assignee` clears it. A `write` of the whole description needs a prior read of it. A save fails with `TASK_MEMORY_CONFLICT` when the task changed after your read.
- `task://LPT-12/comments`: the comments, oldest first. `write` the text to `task://LPT-12/comments/new` to add one. A comment is posted as the provider's own user, so it does not carry an author you choose.
- `task://new`: `write` a JSON object with `title` and optional `description`, `status`, `labels` (an array) and `assignee`. It returns the address of the new task.
- `task://`: list tasks, newest first, with the filters `task://?status=In%20Progress&label=Bug&assignee=Alex&limit=20`. A page that has more tasks ends with a `More:` address; read it for the next page.
- `task://?query=words`: the complete titles and descriptions of the tasks that contain the words, each line as `task://LPT-12/description:3:text`. The filters above work here too.

Statuses, labels and assignees are the provider's own: a local folder takes any text, Linear only the workflow states, labels and users of its team. With Linear, `query` is Linear's relevance search: it also returns loosely related tasks, and it gives only the start of a long description. Such a text ends with the address of the full description.

## Work with addresses

```js
await edit("task://LPT-12/state", (text) => text.replace("[ ] 2.", "[x] 2."));
await edit("task://LPT-12/findings", (text) => text + "- The cache keeps old names.\n");
await write("task://LPT-12/verification", "Unit tests pass."); // creates the section, or replaces it after a read
await write("task://LPT-12/milestones/new", "Parser merged."); // each write adds one milestone
const address = await write("task://new", JSON.stringify({ title: "Parser drops the last line" }));
```

`write` returns the address of what it created. Every save of a section makes a new version, and the previous versions stay readable in the history. To restore one, read it and write its text to the section.

Before you report the task as delivered, write to `task://LPT-12/sync` so Linear shows the final memory.

## Bind the session to a task

Use `bind_task` with `action: "bind"` and the task identifier to bind the session to the task you work on. After every compaction its card, State and latest milestones come back as a message; a part that could not be read is named there with its error code, so read that address yourself. Update State as you work: the message holds State as of the compaction.

## Concurrency

Several agents can work on one task. A save succeeds only if the section still has the version your edit was based on:

- `edit` applies to the current text and fails with `TASK_MEMORY_CONFLICT` when another agent saved in between.
- `write` of a whole section replaces only the version you last read or saved in this session. If someone saved after that, it fails with `TASK_MEMORY_CONFLICT`. A section you have not read fails with `TASK_MEMORY_READ_FIRST`.

After a conflict, read the section again and redo your edit on the current text. Keep the other agent's changes.

## Errors

An error names the problem and the next step. When the effect of a save is unknown, read the address before you retry, so you do not save a milestone twice. A sync that lists Linear errors keeps the changes in the queue, and the scheduled job retries them. After a second failure, or when the configuration is wrong, tell the user.
