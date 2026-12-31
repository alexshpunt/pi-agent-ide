# Agent data

Agent data is what an agent keeps about its work: tasks, task state sections, milestones and memory. This integration defines one provider interface per domain and a local provider that stores every domain as Markdown files with front matter. A per-project config chooses the provider for each domain.

This version adds the interfaces, the config, the local provider, the Supabase provider for task state and milestones, the shared Git commit code and the memory domain. It registers the `task://` resources for task state sections and milestones (the agent guide is `src/task-state/task-memory.md`, `docs:task-memory` in Pi) and `memory://`: records, recall, the file-tool guard and the Notion mirror run on the memory interface (see [Memory](#memory)). With a `tasks` provider other than `default`, the same `task://` resources also show and edit the task card, its comments, and list and search tasks (see [Task cards](#task-cards)). Linear keeps serving everything else through `linear://`.

## Providers and domains

| Domain       | Interface           | What it holds                                                            |
| ------------ | ------------------- | ------------------------------------------------------------------------ |
| `tasks`      | `TaskProvider`      | Create, read, update fields, comments, list and search                   |
| `state`      | `StateProvider`     | Named Markdown sections per task with compare-and-swap saves and history |
| `milestones` | `MilestoneProvider` | An append-only log per task                                              |
| `memory`     | `MemoryProvider`    | Records and catalogs                                                     |

The interfaces are in `src/providers.ts`. Every failure is an `AgentDataError` with one of the stable codes in `src/errors.ts`:

| Code                           | Meaning                                                                               |
| ------------------------------ | ------------------------------------------------------------------------------------- |
| `AGENT_DATA_TASK_NOT_FOUND`    | The task does not exist.                                                              |
| `AGENT_DATA_VERSION_NOT_FOUND` | The section version does not exist.                                                   |
| `AGENT_DATA_RECORD_NOT_FOUND`  | The memory record or catalog does not exist.                                          |
| `AGENT_DATA_CONFLICT`          | The object changed since the version the caller based a change on, or already exists. |
| `AGENT_DATA_ALREADY_EXISTS`    | A move or create would replace an existing memory record.                             |
| `AGENT_DATA_INVALID_ARGUMENT`  | An identifier, name or field breaks the rules of the interface.                       |
| `AGENT_DATA_PARENT_MISSING`    | A memory record needs its catalog first.                                              |
| `AGENT_DATA_NOT_EMPTY`         | A memory catalog still holds records.                                                 |
| `AGENT_DATA_COMMIT_FAILED`     | Git refused the commit; the files are restored.                                       |
| `AGENT_DATA_LOCK_TIMEOUT`      | Another process held the store lock too long; nothing changed.                        |
| `AGENT_DATA_CORRUPT_FILE`      | A stored file cannot be parsed.                                                       |
| `AGENT_DATA_CONFIG_INVALID`    | The per-project config is invalid.                                                    |
| `AGENT_DATA_NOT_CONFIGURED`    | A service provider has no connection settings.                                        |
| `AGENT_DATA_UNAUTHORIZED`      | The service refused the credentials.                                                  |
| `AGENT_DATA_UNAVAILABLE`       | The service did not answer; check `effect` before retrying a mutating call.           |
| `AGENT_DATA_REQUEST_FAILED`    | The service answered with an error.                                                   |
| `AGENT_DATA_SERVICE_FAILED`    | The service's mirror function failed.                                                 |
| `AGENT_DATA_SYNC_BUSY`         | Another mirror run is in progress.                                                    |

`message` of an error may name paths; only `code` is meant for the agent.

A new provider (Linear, Supabase) runs the contract suites in `tests/contract/`: `describeTaskProviderContract`, `describeStateProviderContract`, `describeMilestoneProviderContract` and `describeMemoryProviderContract`. Each takes a function that opens a fresh, empty provider.

## Config

The config is a JSON file outside every project: `${PI_CODING_AGENT_DIR:-~/.pi/agent}/config/pi-agent-data.json`. The environment variable `PI_AGENT_DATA_CONFIG` names another file. It is read on every call, so an edit applies without a reload.

```json
{
  "linearProjectTasks": true,
  "projects": {
    "/work/app": {
      "providers": {
        "tasks": "local",
        "state": "local",
        "milestones": "local",
        "memory": "local"
      },
      "local": { "folder": "/data/app-agent-data", "taskPrefix": "APP" }
    },
    "/work/service": {
      "providers": { "tasks": "linear" },
      "linear": { "workspace": "acme", "team": "SVC" }
    }
  }
}
```

- `linearProjectTasks` opts in to Linear task cards in any folder with a `.linear-project` in it or an ancestor. Its JSON must contain `workspace` and `project`. The project's lead team is used, or its only team if it has no lead. For an ambiguous team, configure an explicit project entry. An explicit entry overrides this setting, including when its task provider is `default`. Omit the setting or set it to `false` to keep the default behavior.
- `circusTasks` lets `task://` read and save the tasks that are in Circus there (see [Circus tasks](#circus-tasks)). It comes before every entry in `projects`. Omit it or set it to `false`, and no call goes to Circus.
- The key of `projects` is the project's canonical directory (symbolic links resolved). An entry applies to a session whose working directory is that directory or a folder below it, and to a linked Git worktree of a repository whose main work tree is that directory.
- `providers` names the provider of each domain. Allowed values: `tasks`: `default`, `local`, `linear`; `state` and `milestones`: `default`, `local`, `supabase`; `memory`: `default`, `local`, `circus`. A domain without a value is `default`.
- `default` is today's behavior: Linear tasks through `linear:`, Supabase state and milestones through this integration's Supabase provider (the same data and settings pi-agent-state used), and memory from the store that `pi-agent-memory.json` lists for the project, if any (see [Memory](#memory)). Without the file, or without an entry for the project and the global opt-in, every domain is `default`.
- `local.folder` is an absolute folder outside the project and its Git repository. Agent data never lives in a project's repository. It is required when any domain is `local`.
- `local.memoryFolder` is where memory records live below `local.folder`: a relative folder such as `memory` (the default) or `notes/memory`. It cannot be `tasks`.
- `local.taskPrefix` is the prefix of new task IDs, such as `APP` for `APP-12`: 1 to 10 upper case letters and digits, starting with a letter. It defaults to `TASK`.
- `linear.workspace` and `linear.team` are required when `providers.tasks` is `linear` and are rejected otherwise: the Linear workspace (the name in its URL) and the team key or name that owns new tasks and bounds list and search.

An invalid config fails with `AGENT_DATA_CONFIG_INVALID`; it is never silently ignored. The `supabase` provider serves `state` and `milestones` (`default` means the same). `state` and `milestones` can use different providers; the `sync` action and the mirror status belong to the Supabase state provider.

## Task cards

When `providers.tasks` is `local` or `linear`, `task://` also serves the task card: `task://ID` shows the card with the memory overview and the latest comments; `task://ID/title`, `status`, `labels`, `assignee` and `description` read and edit one field as a file; `task://ID/comments` and `comments/new` read and add comments; `task://new` creates a task from a JSON object; `task://` and the Search tool list and search tasks. The agent guide is `src/task-state/task-memory.md`. With `default`, nothing changes: `task://` serves task memory only, and cards stay with `linear://`.

The code is in `src/task-state`: `address.ts` parses the addresses, `cards.ts` maps edits to `TaskProvider` calls and checks values, `card-view.ts` and `format.ts` build the text, and `resources.ts` registers the read, edit and search resources. A card never makes memory fail: when the provider is down, the overview shows the problem and the memory.

The names `title`, `status`, `labels`, `assignee`, `description`, `comments`, `milestones`, `sync` and `history` are reserved, so a memory section cannot use them.

## Binding a session to a task

The `bind_task` tool binds the current session to a task by identifier, shows the binding and clears it (`action`: `bind`, `show`, `clear`). The binding is a session entry (`agent-data-task-binding`, written with `pi.appendEntry`), so it follows reloads, resumes, forks and `/tree` moves: the last entry on the active branch decides. It does not depend on any goal of the session. Binding checks the task's card when the project's task provider serves one: an unknown identifier is refused and nothing is bound; when the provider is down or serves no card, the task is bound and the tool result says it was not checked.

After every compaction (`session_compact`), the integration reads the bound task again from the project's providers and sends one custom message (`agent-data-task-context`, shown in the transcript) with:

- the card: title, status, assignee, labels and description (cut at 6,000 characters);
- the State section (cut at 30,000 characters);
- the latest 5 milestones (each cut at 1,500 characters).

Each part fails on its own. A part the provider could not read is named in the message with its public error code and the address to read, so a provider failure never goes unnoticed and never hides the other parts. A State that fits counts as read in the session, so a whole write of it needs no new read; a cut State does not.

Where the message lands depends on when the compaction ran: while a run is active, or when an overflow retry follows at once, it joins the next model request; after a run ended and while the session is busy, it waits for the next prompt; an idle session just stores it. Code: `src/task-binding` (tool, entries, event handling) and `src/task-state/bound-context.ts` (the text); `TaskState.boundContext` collects the parts.

### Pending work

A session bound to an open task answers `agent:pending-work` requests (version 1) with one item, so a consumer such as Herdr sees the open task and keeps the terminal from sleeping, like other pending work. The item is `kind: "task"`, `state` the task's status name, `summary` the task identifier and status, `wakes: false` (it never wakes the agent) and `startedAt` the time of the binding entry. "Closed" is decided by the status's category when the provider reports one: `completed`, `canceled` and `duplicate` (Linear's own categories; they cover custom names such as Shipped, and the Duplicate state) are closed, and `triage`, `backlog`, `unstarted` and `started` are open. The category follows the workflow, not the name: a team's state named Blocked that Linear files under `canceled` is closed. Without a category, as with the local provider or an unknown category, the name decides: Done, Completed, Canceled, Cancelled and Duplicate (case-insensitive) are closed. Everything else is open, so Backlog, Todo, In Progress and In Review all count. The Linear provider takes the category from the `statusType` field of the issue that `get` reads. The item disappears after a status read finds that the task is Done or Canceled, when the binding is cleared, and when the session switches to a branch without one. Pending-work polls use the last known status and never read the provider; status is refreshed on binding, session restore and before a run settles, so closure while idle is noticed at the next refresh.

- An unreadable status counts as open: before the first read and after a failed read (provider down, task not found) the item reports `state: "unknown"`. A project whose tasks domain serves no card (`providers.tasks` is `default` without a Linear project binding) publishes nothing, because the task cannot be judged.
- The snapshot is synchronous and answers from the last read status. `bind_task` records the status it checked; session start and tree restore refresh it in the background. `agent_before_settle` also refreshes it, waiting at most 5 seconds. A task closed externally while idle stays reported until the next refresh; Herdr's sleep hold is reconciled when a run starts or settles.
- Code: `src/task-binding/pending.ts` (`BoundTaskPending`, `publishBoundTask`).

## Linear provider

`src/linear/provider.ts` implements `TaskProvider` over a narrow port, `LinearOperations`, and `src/linear/operations.ts` backs the port with the program `linear-axi`, which owns the connection, the credentials and the transport. Install it when a project's config chooses the Linear provider. `LINEAR_AXI_CONNECTION_FILE` selects another connection than the one of the Pi agent directory.

How a Linear task maps to the interface:

- The task ID is the issue identifier. The `version` is the issue's `updatedAt` as a number; an update that carries an expected version fails with `AGENT_DATA_CONFLICT` when the issue changed. Linear has no compare-and-swap, so a change between that check and the save is not detected.
- `status` is the workflow state name, `labels` replace the issue's labels, `assignee` is a user; the app connection may set a delegate instead of an assignee, so an assignee can read back empty.
- A comment is posted as the connection's user; the `author` of the interface is ignored. Comments are read oldest first.
- `query` of a list finds the issues that have each of the words in the title or in the description. The descriptions are complete.
- Linear refusals map to `AGENT_DATA_UNAUTHORIZED`, a missing connection to `AGENT_DATA_NOT_CONFIGURED`, a timeout or an unknown effect to `AGENT_DATA_UNAVAILABLE`, and any other refusal to `AGENT_DATA_REQUEST_FAILED`.

`tests/linear-provider.contract.test.ts` runs the task contract suite against a fake `LinearOperations`. `tests/task-cards.integration.test.ts` runs the same tool calls in a real Pi session against a local folder and, on a machine with a Linear connection, against the real workspace with temporary issues that the test deletes.

## Supabase provider

The Supabase provider keeps task state in the `task_memory` schema of a Supabase project and keeps a Linear mirror up to date: a scheduled Edge Function copies changed sections and new milestones to the Linear issue's comments. The provider reads its connection settings on every request from `${PI_CODING_AGENT_DIR:-~/.pi/agent}/config/pi-agent-state.json` (`supabaseUrl`, `secretKey`), and the environment variables `PI_AGENT_STATE_SUPABASE_URL` and `PI_AGENT_STATE_SUPABASE_SECRET_KEY` override the file. A task is a Linear issue: its first write registers it through the Edge Function, so an unknown identifier fails with `TASK_ISSUE_NOT_FOUND`. Milestone numbers are global to the database, so they grow but are not consecutive per task.

The task state resources add the mirror (`sync`, mirror status) as the optional `StateProvider.mirror` capability; a provider without it, such as the local one, answers a `sync` write with a note that there is nothing to mirror.

## Circus tasks

With `circusTasks`, each call first looks where its task is. If `hc tasks show` finds the task, its card, sections and milestones come from Circus and are saved there. Otherwise the providers of the project serve it, also when `hc` is absent, old or does not answer. The answer "not there" stays for 30 seconds. A task that this process once found in Circus never goes back to the other providers: a call fails then, because a save in the other store would get lost. New tasks and lists use Circus if `hc tasks ls` reports `kept_here` for the working directory.

- Circus has the sections `state`, `findings`, `deviations` and `verification`. It keeps no old versions and has one version for all texts of a task, so the version of a section here is a hash of its text. A save of one section thus does not make another one look changed.
- The section `agents` is ignored: Circus knows which chats work on a task.
- Milestones and comments are lines in the log of the task.
- The statuses are Backlog, Next, In Progress, Done and Canceled. In Progress takes the task for the chat, and Done finishes it.
- There is no assignee and nothing to mirror.

The code is in `src/circus`: `client.ts` runs `hc`, and `provider.ts` maps the answers.

## Local folder layout

```text
<folder>/
  .agent-data/                       lock folder, ignored by Git
  tasks/
    APP-12/
      task.md                        the task card
      comments/000001.md             one file per comment
      state/findings.md              current version of a section
      state/findings.history/1.md    every earlier version
      milestones/000001.md           one file per milestone
  memory/
    <catalog>/_catalog.md            a catalog's description
    <catalog>/<name>.md              a record in a catalog
    <name>.md                        a root record
```

Every file is Markdown with YAML front matter, a blank line, and the text exactly as the caller saved it:

```markdown
---
id: APP-12
title: Fix the parser
status: Backlog
labels:
  - bug
created_at: 2026-01-02T03:04:05.000Z
updated_at: 2026-01-02T03:04:05.000Z
version: 1
---

The description, as Markdown.
```

- Task cards hold `id`, `title`, `status`, `labels`, an optional `assignee`, `created_at`, `updated_at` and `version`; the body is the description. A task that has only state or milestones has no card.
- Sections hold `version`, `updated_at` and `updated_by`. A save writes the new current file and copies the previous one to `<section>.history/<n>.md` in the same change, so the history works with and without Git.
- Memory files are stored as given; the memory domain above the provider checks their front matter. A record's version is the first 12 hex digits of the SHA-256 of its text.
- New task IDs are the prefix plus the highest counter found in `tasks/`, plus one. Creating a task, a comment or a milestone and saving a section run under a lock that holds across processes, so two agents on one folder get different IDs and never overwrite each other. The lock is the folder `.agent-data/lock`. A lock whose process on this machine is gone is taken over at once; a lock from another machine or without an owner is taken over after 30 seconds. If a call fails with `AGENT_DATA_LOCK_TIMEOUT` and no Pi session is using the folder, delete that folder.
- A file that is a symbolic link is refused with `AGENT_DATA_CORRUPT_FILE`, so a link inside the store cannot expose a file from elsewhere.
- A task's `version` grows with every change of its card and is meant to be compared for equality; the local provider counts 1, 2, 3.

## Git and plain folders

When the folder is inside a Git work tree, each change is one commit that holds exactly the changed files, made before the call returns. The commit message is the change, such as `State APP-12/findings: version 3`, with a `Pi-Session` trailer when the session ID is known. Other files in the repository, staged or not, stay out of the commit. A change that alters nothing makes no commit.

When Git refuses the commit (a hook, a missing identity, a lock), the files are restored and the call fails with `AGENT_DATA_COMMIT_FAILED`; nothing is saved. A folder outside Git, a folder its repository ignores, and a machine without Git get plain atomic file writes and no commits. Section history and the milestone log do not depend on Git.

The shared commit code is `applyChanges` in `src/storage/change-set.ts`.

## Memory

Memory is the domain that serves `memory://`: records with front matter, grouped in catalogs, read and edited with the ordinary tools. The agent guide is `docs:memory` ([memory.md](memory.md)). Code is in `src/memory`:

- `domain.ts` is the memory domain over a `MemoryProvider`: address parsing (`address.ts`), the record rules (`record.ts`: front matter, kinds, summaries, dates), whole-write-needs-a-read, search, and the mapping of provider codes (`AGENT_DATA_*`) to the `MEMORY_*` codes the agent sees. The provider stores text and checks placement only.
- `source.ts` registers the `memory://` texts for `read`, `edit` and `write`, `command.ts` is the program `memory-axi`, and `guard.ts` refuses edits of the files of the store.
- `recall.ts`, `turns.ts` and `extension.ts` look up relevant records when the user sends a message and put `<memory-pointers>` after the message. A record's summary is all a classifier sees. See the recall notes at the top of `recall.ts`.
- `notion-sync.ts` and `bin/notion-sync.ts` mirror the records committed in the store's Git repository to a Notion data source.

### Choosing the store

1. `pi-agent-data.json` with `providers.memory: "local"` stores memory in `<local.folder>/<local.memoryFolder>`.
2. While `providers.memory` is `default` and the project has no entry, the store of `pi-agent-memory.json` (the config of the standalone pi-agent-memory) keeps working in place: `{ "projects": { "/path/to/project": ["/path/to/store"] } }` in the Pi agent directory, with the exact project directory and one store. The folder holds catalogs and records directly, and the integration adds a `.agent-data` folder that Git ignores for its lock. Remove the standalone extension from Pi's settings so `memory://` is registered once.
3. `"memory": "circus"` opens the personal memory of the user in Circus, through `hc memory` (`src/circus/memory.ts`). It needs a chat of Circus whose project may use the personal memory. It needs no `local` entry, and the integration then looks up no records at a message, because Circus does it.

To close a local store, for example after a move to another provider, put a file `CLOSED` into the folder of the memory. Its text is the reason that an agent gets for each refused change. Reading still works.

Neither config makes memory available when it names no store; the widget shows nothing and `memory://` reads fail with `MEMORY_DISABLED`. A store inside a Git work tree gets one commit per change; elsewhere the files are saved without a commit.

### Notion mirror

`node bin/notion-sync.ts` (also `pnpm notion-sync` in this package) pushes the store's repository when it has local commits and mirrors the records committed at `HEAD` to a Notion data source, one page per record; the pages are read-only copies. It reads `~/.config/pi-agent-memory/notion.json` (or the file named by `PI_AGENT_MEMORY_NOTION_CONFIG`) with `token`, `dataSourceId`, `repository` and `store` (the store folder relative to the repository). `deploy/pi-agent-memory-notion-sync.service` and `.timer` run it every 30 minutes as a systemd user timer.
