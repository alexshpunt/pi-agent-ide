# Task memory

Task memory is the persistent memory of your work on a task: named Markdown sections, such as State, Findings, Deviations and Verification, and an append-only milestone log. The project's config chooses where it is stored:

- **Supabase** (the default): saving makes no Linear request. A scheduled job mirrors changed sections and new milestones to the Linear issue's comments every 30 minutes, and the issue gets a link to its task memory. The mirror is one-way: edits to mirror comments in Linear are overwritten. Read the user's own comments in Linear as usual.
- **A local folder**: Markdown files outside the project, with every version kept. Nothing is mirrored anywhere, and the task needs no Linear issue: its identifier is any `PREFIX-<number>`, such as `APP-12`.
- **Circus**: with the setting `circusTasks`, a task that is in Circus is read and saved there. It has only the sections `state`, `findings`, `deviations` and `verification`, no history and nothing to mirror. Milestones and comments are lines in its log. Its statuses are Backlog, Next, In Progress, Done and Canceled. For the steps of your work and all else of such a task, use `hc tasks` and `hc todo`.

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

- `task://LPT-12/title`, `status`, `labels`, `assignee` and `description`: one field as a file. `write` the new value; `labels` takes one label per line; an empty `assignee` clears it. `replace` and `insert` work on `description`, and a whole-description `write` needs a prior read of it. A save fails with `TASK_MEMORY_CONFLICT` when the task changed after your read.
- `task://LPT-12/comments`: the comments, oldest first. `write` the text to `task://LPT-12/comments/new` to add one. A comment is posted as the provider's own user, so it does not carry an author you choose.
- `task://new`: `write` a JSON object with `title` and optional `description`, `status`, `labels` (an array) and `assignee`. The result names the new task's identifier.
- `task://`: list tasks, newest first. Filters go in the query: `task://?status=In%20Progress&label=Bug&assignee=Alex&query=words&limit=20`. A page that has more tasks ends with a `More:` address; read it for the next page. The Search tool takes the same filters: `path: "task://?status=Done"` and the words as `query`.

Statuses, labels and assignees are the provider's own: a local folder takes any text, Linear only the workflow states, labels and users of its team. With Linear, `query` is Linear's relevance search, so it can return loosely related tasks, and a description in a list may be cut short; read the card for the full text.

## Edit sections

Edit a section with the ordinary tools, as a file: `read`, `replace`, `insert`, `delete` of a range, and `write` of the whole body.

- Update State: read it, then `replace` the lines that changed, or `write` the whole new body.
- Append to Findings: `insert` with `after: "end"`.
- Create a section: `write` its body. With Supabase, the first write registers the issue with task memory.
- Add a milestone: `write` the text to `task://LPT-12/milestones/new`. Each write adds one milestone.
- Before you report the task as delivered, write to `task://LPT-12/sync` so Linear shows the final memory.

Every save creates a new version, and the previous versions stay readable in the history. To restore one, read it and write its text to the section.

## Bind the session to a task

Use `bind_task` with `action: "bind"` and the task identifier to bind the session to the task you work on. After every compaction its card, State and latest milestones come back as a message; a part that could not be read is named there with its error code, so read that address yourself. Update State as you work: the message holds State as of the compaction.

## Concurrency

Several agents can work on one task. A save succeeds only if the section still has the version your edit was based on:

- `replace`, `insert` and range `delete` apply to the current text and fail with `TASK_MEMORY_CONFLICT` when another agent saved in between.
- A whole-section `write` replaces only the version you last read or saved in this session. If someone saved after that, it fails with `TASK_MEMORY_CONFLICT`. A `write` to an existing section you have not read in this session fails with `TASK_MEMORY_READ_FIRST`.

After a conflict, read the section again and redo your edit on the current text. Keep the other agent's changes.

## Errors

- `TASK_MEMORY_CONFLICT`: the section changed; read it again and redo the edit.
- `TASK_MEMORY_READ_FIRST`: read the section, then write again.
- `TASK_MEMORY_INVALID_ADDRESS`: the address or section name is invalid; see Addresses.
- `TASK_MEMORY_READ_ONLY`: the overview, history, old versions and the milestone log cannot be edited. Use `milestones/new` to add a milestone.
- `TASK_MEMORY_DELETE_UNSUPPORTED`, `TASK_MEMORY_MOVE_UNSUPPORTED`: sections cannot be deleted or moved. Delete a range inside the body instead.
- `TASK_MEMORY_TEXT_REQUIRED`: write text with `content`.
- `TASK_MEMORY_TOO_LARGE`: a section holds at most 200,000 characters. Move details elsewhere and keep the section short.
- `TASK_MEMORY_INVALID_MILESTONE`: a milestone needs 1 to 4,000 characters.
- `TASK_MEMORY_VERSION_NOT_FOUND`: that version does not exist; read the section's history.
- `TASK_INVALID_FIELD`: a card field or the `task://new` JSON has an invalid value; fix it and write again.
- `TASK_PROVIDER_NOT_CONFIGURED`: the project's config has no task provider, so there is no card; tell the user.
- `TASK_ISSUE_NOT_FOUND`: Linear has no issue with this identifier, or the sync job cannot see it. Check the identifier.
- `TASK_SYNC_BUSY`: another sync has been running for over 30 seconds, and it may have started before your changes. They stay queued for the scheduled job. When Linear must show them now, such as at delivery, write to `sync` again a minute later.
- A sync whose report lists Linear errors fails with that report. The changes stay queued, and the scheduled job retries them.
- `TASK_MEMORY_NOT_CONFIGURED`, `TASK_MEMORY_UNAUTHORIZED`: the Supabase provider has no valid configuration; tell the user.
- `TASK_MEMORY_UNAVAILABLE`, `TASK_MEMORY_REQUEST_FAILED`, `TASK_MEMORY_FUNCTION_FAILED`: Supabase did not answer as expected. When the effect is unknown, read the section, milestone log or overview before you retry, so you do not save a milestone twice.
- `TASK_MEMORY_CONFIG_INVALID`: the project's agent data config is invalid; tell the user.
- `TASK_MEMORY_COMMIT_FAILED`, `TASK_MEMORY_LOCK_TIMEOUT`, `TASK_MEMORY_CORRUPT_FILE`: the local folder refused the change and nothing was saved. Read the section again and retry once; when it keeps failing, tell the user.
- `TASK_MEMORY_FAILED`: another failure; read the section before you retry.
