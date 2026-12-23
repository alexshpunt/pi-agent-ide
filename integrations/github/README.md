<p align="center">
  <img src="assets/banner.png" alt="Pi Agent GitHub" width="100%">
</p>

<h1 align="center">Pi Agent GitHub</h1>

<p align="center">Give your Pi agent GitHub tools for issues, pull requests, discussions and the API, with a selected user or GitHub App identity.</p>

<div align="center">

[![npm version](https://img.shields.io/npm/v/pi-agent-github)](https://www.npmjs.com/package/pi-agent-github)
[![npm downloads](https://img.shields.io/npm/dm/pi-agent-github)](https://www.npmjs.com/package/pi-agent-github)
[![CI status](https://img.shields.io/github/actions/workflow/status/alexshpunt/pi-agent-ide/ci.yml?branch=develop&label=CI)](https://github.com/alexshpunt/pi-agent-ide/actions/workflows/ci.yml)
[![MIT license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

</div>

## Summary

Pi Agent GitHub lets the [Pi coding agent](https://pi.dev/) read, search and change GitHub through addressable resources. The agent can follow a PR to its diff, inspect a review thread, edit an issue body or send a REST request without switching identities or inventing a separate workflow for each object.

| Work                | What the agent can do                                                                                                              |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Issues              | Find, read and create issues; edit bodies, labels, milestones and supported fields; write comments                                 |
| Pull requests       | Create PRs from existing branches; inspect diffs and checks; comment, reply, review and resolve threads; merge with the known head |
| Discussions         | Find categories and posts; create and edit discussions, comments and replies                                                       |
| CI context          | Read workflows, runs, jobs, steps, logs and artifact links                                                                         |
| Projects            | Read organization/user Projects, fields, items and saved views with their filters                                                  |
| Repository context  | Read files and trees at verified refs, commits and comparisons                                                                     |
| Releases and assets | Read and edit supported release resources; upload and read release assets without changing their bytes                             |
| Open API            | Read REST resources and send REST or GraphQL requests when a dedicated view does not cover the operation                           |

Access depends on the selected connection's permissions and repository access. A supported API route is not a promise that your credentials can use it.

### Automatic IDE and standalone modes

With [Pi Agent IDE](https://github.com/alexshpunt/pi-agent-ide) enabled, GitHub plugs into its ordinary `read`, `search` and editing tools. It adds no duplicate GitHub tool family.

Without the IDE extension enabled, GitHub exposes deferred `github_*` tools. Find them through `tool_search`; use them directly or inside Codemode. The addresses, backend and bounded selections are shared between modes. Standalone tools handle GitHub resources and packaged guidance, not local files.

The guides use ordinary resource-tool names. In standalone mode, Read means `github_read`, Write means `github_write`, and other resource tools use the same `github_` prefix. Start with `github_read({path: "docs:github"})`.

Standalone mode uses Pi Agent IDE 1.1 or newer in the 1.x series as a library. It does not enable the IDE tools.

### Built for agents you trust with GitHub

Pi Agent GitHub is designed for YOLO-style work: let the agent use the GitHub API to carry out the task you gave it. The open REST/GraphQL interface is where it has the broadest reach.

In IDE mode, typed high-risk actions such as merging a PR or submitting a review use the IDE's approval policy. Without a configured or remembered grant, unavailable UI or a refused confirmation blocks the action. `/agent-ide-settings` exposes **GitHub YOLO** for skipping those confirmations.

Standalone mode is always YOLO, including typed high-risk actions and headless calls. It does not ask for per-action confirmation and ignores IDE YOLO settings. Only load it for agents you trust with the selected connection's access.

Raw REST/GraphQL writes have no per-request confirmation, including headless mutations and DELETE. They can bypass the typed confirmation routes. Turning GitHub YOLO off does not make the raw API read-only or turn this extension into a sandbox.

Token permissions, payload checks and known-head requirements still apply. The agent must still follow your intent. See [access and recovery](docs/github-access.md) before using it for destructive work.

### Follow structure instead of scraping pages

A GitHub card links to its body, fields, comments, schemas and actions. The agent follows the resource it needs and reads the rest only when it matters.

- Open native GitHub URLs, explicit `github://owner/repository` addresses or supported API URLs.
- Discover issues, PRs and discussions within an explicit repository.
- Search a selected body, comment, file or response without crawling its links.
- Edit the intended text through guarded selections and supported editors.
- Read an action's schema before sending its JSON payload.
- Follow exact pagination links; incomplete pages stay visibly incomplete.

This keeps large PR conversations and API responses out of the agent's context until it needs them. It also keeps the distinction between reading an object and reading every object linked from it.

### Use the API when a dedicated view is not enough

The agent can read an exact REST resource, follow its links, and search the selected response. Write accepts intentional REST requests and GraphQL queries or mutations through the same selected connection.

Responses become session-owned resources that the agent can inspect before deciding what to do next. Expired responses fail rather than silently replaying the original request. The [coverage catalog](docs/github-coverage.md) points to API families; it does not claim every GitHub browser page has a native mapping.

### Choose a connection and know what changed

Connect your own App through device login, your own App's bot through its key file, or a PAT. Native calls use the session's selected profile. They do not call `gh`, search other saved accounts or change identity after a failed request. Global and project defaults and session overrides let separate agents work under different profiles.

Mutation receipts name the affected resource so the agent can reread it. A failed request and an unknown remote effect are different outcomes: an unknown write might already have reached GitHub. The agent must inspect it before retrying, including when switching tools.

## Installation

The GitHub package is not published yet. To try it now, use a [checkout or packed candidate](docs/development.md).

After the package is published, install it in [Pi](https://pi.dev/) with Node.js 24 or newer:

```bash
pi install npm:pi-agent-github
```

Remove GitHub with `pi remove npm:pi-agent-github`. This leaves the IDE extension and saved GitHub connections alone.

To try it for one session without changing your settings:

```bash
pi -e npm:pi-agent-github
```

To use the shared IDE tools, also install and enable [Pi Agent IDE](https://github.com/alexshpunt/pi-agent-ide):

```bash
pi install npm:pi-agent-ide
```

Pi packages run with your system permissions. This one can change repositories your selected connection can access. Review it before installing.

### Connect your GitHub account

Run `/github` after reloading Pi. Log in with **your own App's Client ID**, your App's installation bot through its external private-key file, or a PAT through hidden terminal input. No publisher App or hosted login service is involved.

Adding a connection saves it without switching accounts or setting a default. Select an account for this session or as the global default for new sessions. Other running sessions keep their selection. The account list marks the active and default connections. See [setup](docs/setup.md) for login and logout details.

Tokens stay in owner-only local files outside repositories. They are plaintext, not encrypted; App keys remain separate files. Saved connections also work in non-interactive Pi. Existing PiClanker settings can be imported without changing them. See [setup](docs/setup.md) for each login method, storage and troubleshooting.

## Start using it

Ask the agent to read `docs:github` and choose the guide for the job. For example:

> Find open bugs in this repository, read the relevant discussions, and draft a fix PR against the existing feature branch. Ask before merging.

In IDE mode, a read looks like this:

```js
const issue = await tools.read({
  path: "https://github.com/owner/repository/issues/17",
});
if (issue) text(issue.text);
```

In standalone mode, discover the GitHub tools and use `tools.github_read` for the same call. Read the returned body or action link separately rather than assuming the card includes it.

## GitHub event broker

The broker is an independent user service. It reads the receiver URL and consumer token from the owner-only `~/.config/agent-infrastructure/worker.json` and authenticates GitHub requests with the configured PiClanker App. State and the local Unix socket live under `~/.local/state/pi-agent-github/`. It discovers repository bindings in main checkouts through their `.linear-project` files. Start or reconnect performs a single GraphQL head query and reads active workflows and their latest eligible push runs from the Actions API. An incomplete scan is not treated as proof of a complete green state. A repository that has no complete state, such as one bound after the start, is read in full when its next push run completes, at most three times until the next reconnect or stream reset.

Link the unit from a verified checkout, then set `PI_GITHUB_BROKER_ROOT` to the checkout path and `PI_GITHUB_BROKER_WORKSPACE` to the GitHub owner and Linear workspace used for route discovery in a user-service drop-in:

```sh
systemctl --user link /path/to/pi-agent-ide/integrations/github/systemd/pi-github-broker.service
systemctl --user edit pi-github-broker.service
# Add under [Service]:
# Environment=PI_GITHUB_BROKER_ROOT=/path/to/pi-agent-ide
# Environment=PI_GITHUB_BROKER_WORKSPACE=OWNER
systemctl --user enable --now pi-github-broker.service
journalctl --user -u pi-github-broker.service -f
```

A Pi started in a folder whose `.linear-project` has `"listen":"ci"` subscribes to its `project` and optional `projects` array. The channel can instead be an array, for example `"listen":["ci","alarms"]`; `alarms` subscribes independently of project. Messages are persisted before acknowledgement, so an absent manager receives pending events on reconnect.

If a red notification has no project listener for two minutes, the broker queues one notice on the `alarms` channel without removing the original. A green transition before that deadline cancels the notice, while both CI messages remain available to the project listener.

### CI notices

Any saved TUI or RPC session, with or without a project binding, can ask for one message when the CI of a commit, pull request or run has finished, by writing its `…/ci-notice` resource (see the context guide, `docs/github-context.md`). The broker accepts repositories of the App installation, keeps the requests in its state file, reads the run list when a request arrives, when the last known run has finished and after each reconnect to the receiver, and delivers the message to the session that asked. A message that was not acknowledged and a delivered request are dropped after 7 days. Runs of branches other than the default one, including pull request runs, need a receiver that sends every branch (response header `x-workflow-run-branches: all`); without it such requests are refused.

### Local client protocol

Connect to `~/.local/state/pi-agent-github/broker.sock` (or `PI_GITHUB_BROKER_SOCKET` for the Pi listener). Frames are UTF-8 newline-delimited JSON. A client sends `{"type":"subscribe","projects":["PROJECT_ID"],"events":["push"]}`; either list may be omitted. The broker sends `{"type":"ci","id":"…","project":"PROJECT_ID","message":"…"}` and retains it until `{"type":"ack","id":"…"}`. The reserved project `:alarms` receives availability alarms. Push subscribers receive `{"type":"push","seq":…, "repository":"owner/name", "defaultBranch":"…", "payload":…}`. Push delivery is live-only; clients should handle reconnects. For CI notices, `{"type":"ci-notice","action":"offers"|"request"|"status"|"cancel","session":"ID","projects":[],"repository":"owner/name","target":{"kind":"commit"|"pull"|"run","ref":"…"}}` gets one `{"type":"ci-notice-reply","ok":…}`. A `subscribe` with `"session":"ID"` receives that session's messages, which carry `session` and `address`, and first a `{"type":"ci-notice-open","requests":[…]}` frame with what the session still waits for: open requests and messages not yet acknowledged. Protocol kinds are namespaced so other broker sources can be added without changing framing.

#### Notices of a local service

A local service can send a short notice to the manager of a project over the same socket, without a `subscribe`:

```json
{
  "type": "project-notice",
  "id": "3f0c9a52-7b1e-4f53-9d0a-2c6b8e41d7aa",
  "project": "11111111-2222-4333-8444-555555555555",
  "message": "backup: the nightly run failed"
}
```

`id` is chosen by the sender and `project` is a Linear project ID, both UUIDs in the lowercase 8-4-4-4-12 form. `message` is not blank and at most 4096 bytes in UTF-8; line breaks are allowed. Other fields are ignored. The manager sees the text as sent, so the text must name its source. When the notice waited for a minute or longer, the broker puts a line with its age and original time before it.

The broker answers in the order of the requests. Keep the connection open until the reply arrives: a client that has already closed its sending side gets none, although its notice is stored.

- `{"type":"project-notice-ack","id":"…"}`: the notice is on disk, or this `id` was accepted before. It does not say that the manager has read it.
- `{"type":"project-notice-refused","id":"…","reason":"…"}`: the input is invalid and nothing is stored. `id` is the value sent, or `null` when it was not a string. `reason` is text for people; do not retry the same request.
- No reply (no socket, a closed connection, or nothing after 60 seconds): the result is unknown. Send the same `id` again later.

The notice goes only to a listener of its project and waits without a time limit until the manager's session acknowledges it. It raises no alarm while it waits, also for a project that no listener knows.

One `id` is one notice: a new occurrence needs a new `id`, also when its text is the same. A repeated `id` gets `ack` and delivers nothing; its `project` and `message` are not compared. The broker keeps the `id` for 30 days after the manager's acknowledgement, also across restarts. After that the same `id` counts as a new notice.

## Limits

- The selected credentials' repository access and permissions bound every operation. Authentication failures stop native access.
- Native object discovery is repository-scoped. Text search has no global content index or recursive crawl.
- Pre-save checks detect known conflicts; they are not atomic compare-and-swap.
- Text and friendly file views are bounded to 2 MiB; binary transport to 25 MiB.
- Release assets are the supported upload store. Browser issue/comment attachment uploads are not emulated through undocumented endpoints.
- Binary metadata is not archive, PDF or OCR extraction. Supported images and text have readable views; other formats expose original bytes.
- Local Git branches, commits and pushes remain normal Git work. No Git executor or browser automation is hidden behind the resource tools.

Pi Agent GitHub is experimental and under active development. Interfaces and behavior may change.

## Feedback and contributions

If something breaks or does not fit your workflow, [open an issue](https://github.com/alexshpunt/pi-agent-ide/issues) or start a [discussion](https://github.com/alexshpunt/pi-agent-ide/discussions). Bug reports, ideas, questions and pull requests are welcome.

Include the Pi/package versions, the kind of resource you used and a redacted error or reproduction. Do not post App keys, access/refresh tokens, private repository content or signed download URLs.

## Documentation

| Document                                            | Contents                                                         |
| --------------------------------------------------- | ---------------------------------------------------------------- |
| [Setup](docs/setup.md)                              | Your own App/PAT connections, local storage and session profiles |
| [Capabilities and limits](docs/capabilities.md)     | Resource coverage and boundaries                                 |
| [Start here](docs/github.md)                        | Choosing a focused agent guide                                   |
| [Discovery](docs/github-discovery.md)               | Repository discovery and selected-resource search                |
| [Issues](docs/github-issues.md)                     | Bodies, metadata, comments, labels and milestones                |
| [Pull requests](docs/github-pulls.md)               | Diffs, review comments, threads, reviews and merge               |
| [Discussions](docs/github-discussions.md)           | Categories, posts, comments and replies                          |
| [Files and artifacts](docs/github-files.md)         | Repository files and byte-preserving release assets              |
| [Repository and CI context](docs/github-context.md) | Checks, workflows, Projects, trees, commits and links            |
| [Open API](docs/github-api.md)                      | REST/GraphQL requests and response resources                     |
| [Coverage catalog](docs/github-coverage.md)         | API-family entry points and access limits                        |
| [Access and recovery](docs/github-access.md)        | Selected identity, confirmations and uncertain effects           |
| [Development](docs/development.md)                  | Checkout setup and checks                                        |

## License

[MIT](./LICENSE)
