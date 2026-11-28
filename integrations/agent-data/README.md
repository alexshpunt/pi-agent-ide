# pi-agent-data

Pluggable storage for agent data in Pi Agent IDE: tasks, task state sections, milestones and memory. One provider interface per domain, a per-project config that chooses the provider of each domain, and a local provider that keeps every domain as Markdown files in a folder outside the project. In a Git folder each change is one commit; elsewhere the files are just saved.

The extension serves `memory://`: records, recall of relevant records for each user message, the file-tool guard and a Notion mirror, all on the memory interface of the local provider. It loads without Linear, Supabase or any config. `task://` is not part of it yet.

## Setup

Run `pnpm install` at the repository root to link the workspace dependencies. Install Pi Agent IDE and add the absolute path to `integrations/agent-data` to Pi's `packages` in `settings.json`, then reload Pi. This integration is not published to npm.

See [the guide](docs/agent-data.md) for the config, the local folder layout and the error codes.

## Verification

Run `pnpm --filter pi-agent-data typecheck` from the repository root to check the package, and `npx vitest run` in `integrations/agent-data` for its tests.
