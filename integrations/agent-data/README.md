# pi-agent-data

Pluggable storage for agent data in Pi Agent IDE: tasks, task state sections, milestones and memory. One provider interface per domain, a per-project config that chooses the provider of each domain, and a local provider that keeps every domain as Markdown files in a folder outside the project. In a Git folder each change is one commit; elsewhere the files are just saved.

This version defines the interfaces, the config, the local provider and a Supabase provider for task state and milestones. It registers the `task://` resources on them: the sections (State, Findings and others) and the milestone log of a task. Agents read and edit them with the ordinary `read`, `write`, `replace`, `insert` and `delete` tools. The Supabase provider keeps the data of the former standalone pi-agent-state extension, which this integration replaces.

It also serves `memory://`: records, recall of relevant records for each user message, the file-tool guard and a Notion mirror, all on the memory interface of the local provider. This integration replaces the standalone pi-agent-memory extension: remove it from Pi's settings, because both register `memory://`. A store listed in `pi-agent-memory.json` keeps working in place.

The `bind_task` tool binds a session to a task; after every compaction the task's card, State and latest milestones come back into the agent's context (see [the guide](docs/agent-data.md#binding-a-session-to-a-task)).

The extension loads without Linear, Supabase or any config.

## Setup

Run `pnpm install` at the repository root to link the workspace dependencies. Install Pi Agent IDE and add the absolute path to `integrations/agent-data` to Pi's `packages` in `settings.json`, then reload Pi. This integration is not published to npm. Remove the standalone pi-agent-state package from `packages`: both register `task://`.

Task state uses Supabase unless the project config says `local`. Its connection settings are the ones pi-agent-state used: `${PI_CODING_AGENT_DIR:-~/.pi/agent}/config/pi-agent-state.json` with `supabaseUrl` and `secretKey`, or the environment variables `PI_AGENT_STATE_SUPABASE_URL` and `PI_AGENT_STATE_SUPABASE_SECRET_KEY`. The database schema and the Edge Function that mirrors task memory to Linear comments live in [alexshpunt/supabase-config](https://github.com/alexshpunt/supabase-config).

The program `memory-axi` works with the same store from any shell, for people and for agents without `memory://`: it reads, searches, writes, renames and deletes records. `memory-axi --help` lists its commands. `npm install --global <path of this package>` puts it into the `PATH`.

See [the guide](docs/agent-data.md) for the config, the local folder layout and the error codes. The agent guide for `task://` is `src/task-state/task-memory.md`, available in Pi as `docs:task-memory`.

## Verification

Run `pnpm --filter pi-agent-data typecheck` from the repository root to check the package, and `npx vitest run` in `integrations/agent-data` for its tests. `npx pi-test run -- vitest run --config vitest.integration.config.ts tests/task-state.integration.test.ts` runs real Pi against a local folder and, when Supabase is configured and a management token is available (`SUPABASE_ACCESS_TOKEN` or the Supabase CLI login), against a fake issue in Supabase that it deletes afterwards.
