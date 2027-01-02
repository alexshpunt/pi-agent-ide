# Development

## Requirements

- Pi 1.5.2 with `pi` on `PATH` for the pinned integration tests;
- Node.js and pnpm;
- Git.

## Set up a checkout

```bash
git clone https://github.com/alexshpunt/agent-ide.git
cd pi-agent-ide
pnpm install
```

## Run the unified extension

The root package uses the same single entrypoint as the published package:

```bash
pi --no-extensions -e .
```

`--no-extensions` prevents an already installed copy from loading at the same time. Explicit `-e` extensions still load.

Use the project config at `.pi/pi-agent-ide/extensions.json` to disable built-ins or turn on built-ins that are off by default for this checkout. A global config can be placed at `~/.pi/agent/pi-agent-ide/extensions.json`.

## Test

Run unit tests after changing a covered component:

```bash
pnpm exec vitest run --config vitest.config.mjs
```

Before running the local web fallback or SSH browser integration tests, install the Chromium revision pinned by the checkout's Playwright dependency:

```bash
pnpm test:integration:install-browser
```

Run this after `pnpm install` in each checkout. On Linux, append `--with-deps` if the host is missing Chromium's system libraries. The tests use the checkout's executable even when a system Chrome is installed. A missing or unusable executable produces a setup error with the install command.

Run real-Pi integration tests after changing extension loading, tools, hooks, sessions, rendering, or filesystem behavior:

```bash
pnpm test:integration
```

Integration tests use `pi-coding-agent-test`. They start real Pi processes with scripted model responses and preserve traces and terminal artifacts under `.tmp/test-runs/`.

The root runner uses native rendering by default. The published harness's raw renderer imports private files relative to the CLI and cannot start with Pi 0.99.1's bundled CLI. Explicit `rawMode: true` still exposes that failure; it is not silently replaced. Result and filesystem assertions remain enabled.

Tests that need an unchanged conversation use `#integration/support/pi-runtime/native-pi-coding-agent-test.js`. The root `pi-coding-agent-test` alias uses the same native adapter and keeps its existing surrounding read calls. Both adapters forward explicit launch options; the native adapter also reads the system prompt from Pi 0.99's transcript system messages using the SDK.

`pnpm test:integration:shards` runs four standalone shards. Each scenario closes its Pi process instead of retaining a shared process for every fixture configuration. Each run prints its own log directory under `.tmp/integration-shards.*`, so parallel audits do not overwrite each other's logs. Set `LOG_DIR` to choose another parent directory.
CI uses the same four shards without changing test or job timeouts. The required `develop` check names are recorded beside the shard matrix in [the CI workflow](https://github.com/alexshpunt/agent-ide/blob/develop/.github/workflows/ci.yml). Set `REPORT_DIR` to write a separate `integration-N.xml` JUnit report for each shard. CI retains all shard reports and logs, and builds the release candidate only after every shard passes.

`--no-extensions` also disables Pi's native built-ins. Native fixtures explicitly load `builtin:codemode`, `builtin:tool-search`, and `builtin:mcp`; ordinary fixtures do not. `native-host.integration.test.ts` checks the version inside the launched process, deferred discovery, nested execution, and isolation from personal MCP servers.

### Delayed terminal output

Terminal sessions keep the launching tool call, its visible outer call, and the Pi session ID. `tmux` controls that same process and does not take ownership of its later output. Reload keeps this metadata with the live process. A process without a known owner, or one carried into another Pi session, stays unlinked rather than borrowing another call's identity.

Completion and stale notices send the existing agent payload through hidden custom messages. Separate display-only entries carry `parentToolCallId`; mixed completion batches split into one entry per visible owner. This lets fullscreen consumers place each card beside its launch without changing chronological session history or copying the full card into Conversation. Historical visible terminal messages still render.

### Tasks for real models

`benchmarks/tool-capabilities/README.md` in the checkout describes a small runner that gives ordinary tasks to real models and checks the files at the end. The runs cost money.

### Watch integration tests live

Use the project command to watch every test in one file:

```bash
pnpm test:integration:live -- \
  tests/integration/path/to/example.integration.test.ts
```

Use the explicit named-test command when you only want one test:

```bash
pnpm test:integration:live:test -- \
  tests/integration/path/to/example.integration.test.ts \
  "shows the expected result"
```

Both commands repeat the test until you press `Ctrl+C`. They use the `gpt-5.6-sol-xhigh` stream profile and wait 1000 ms between runs.

Override either default after the file or test name:

```bash
pnpm test:integration:live -- \
  tests/integration/path/to/example.integration.test.ts \
  --stream-profile gemini-3.5-flash \
  --pause-ms 500
```

Add `--once` for one run. Add `--delay-ms 17` to use a fixed delay instead of a stream profile.

VS Code provides two launch targets under **Run and Debug**:

- **Watch integration test file live** asks for a file and runs every test in it;
- **Watch named integration test live** also asks for the test name.

Both targets run the matching project command in the integrated terminal.

You can also call `pi-test` directly when you need full control over the wrapped test command:

```bash
pnpm exec pi-test live \
  --stream-profile gpt-5.6-sol-xhigh \
  --pause-ms 1000 \
  -- \
  vitest run tests/integration/path/to/example.integration.test.ts \
  -t "shows the expected result" \
  --config vitest.integration.config.mjs
```

Completed runs leave terminal records under `.tmp/test-runs/`. Replay a recorded case without running its tools again:

```bash
pnpm exec pi-test replay ".tmp/test-runs/path/to/test/case"
```

Use the exact artifact directory reported by the test run. Add `--play` to play the recorded terminal frames.

Check package paths before committing:

```bash
pnpm check:paths
```

Imports of TypeScript files name the `.ts` file, for example `#src/core/read-core.ts` or `./position-map.ts`, not `.js`. Pi loads a local checkout through jiti, which tries a `.js` specifier's missing file before it finds the `.ts` file; with about 1,700 such imports, loading the extension from sources took four times longer. `pnpm check:imports` reports `.js` imports of TypeScript files, and `pnpm check` runs it.

Each test file needs a runner: a Vitest config or a `node --test` package script that matches it. `pnpm check:test-runners` names the files that have none, and `pnpm check` runs it.

## Build the public package

Build and validate the single publishable tarball:

```bash
pnpm package:public
```

The result is written to `.agents/tmp/public-package/`. The tarball contains the umbrella extension and its private workspace packages as bundled dependencies. Tests, development files, hooks, temporary files, and private package metadata are excluded.

Only the `pi-agent-ide` tarball is intended for registry publication. The bundled package names are implementation details and are not published separately.

The release runs compiled JavaScript from `dist/`. Its public entrypoints share generated chunks, so the extension and plugins use the same runtime modules. Source files remain for TypeScript consumers and module-relative resources. Development still loads `src/pi-agent-ide.ts` directly. PDF, browser, and HTML extraction dependencies load on first use instead of during startup. `dist/` and the bundled packages' `runtime/` directories have a `package.json` without a module type, so Pi's extension loader transforms them with the running Pi's modules instead of importing them natively; a native import would resolve `@earendil-works/*` and `typebox` from an importing plugin's own `node_modules` and load a second copy of Pi's packages.

To check an installed tarball, create a clean directory outside the checkout and install it with production dependencies. Pass that directory (the parent of `node_modules`) to the package integration tests:

```bash
PI_AGENT_IDE_TEST_INSTALLATION=/path/to/installation \
  pnpm exec vitest run --config vitest.integration.config.mjs \
  tests/integration/composite/release-runtime.integration.test.ts
```

These checks exercise first-use resources, browser fallback against a local page, external plugins, reload, and prompt parity. They need a system Chrome or Chromium executable. The package-specific suite is skipped when no installation is supplied.

Compare baseline and candidate installations using the same Node and Pi versions:

```bash
node scripts/measure-startup.ts \
  /path/to/baseline/extension-entry \
  /path/to/candidate/extension-entry \
  .agents/tmp/startup-comparison
```

Use the entry declared in each installed package's `pi.extensions`. The script records an initial run separately, then five interleaved fresh-process runs for each variant and Pi alone. It measures process-to-RPC-ready time, not TUI rendering or import time alone. `PI_COMMAND` can select the Pi executable. Startup Doctor hints run after session readiness and are cancelled when their session ends.

## Try development builds

For local changes, use the `develop` checkout. Run `pnpm install --frozen-lockfile` before loading it as a local Pi package. This checkout uses pnpm workspaces, so do not install it through `pi install git`.

To try a verified build without a checkout, download the `nightly-package` artifact from a successful [Develop nightly](nightly.md) run. The archive contains the tested `develop` commit and is retained for 30 days. The nightly guide explains how to install it in a disposable Pi environment. Nightlies do not publish to npm.

Public `main` carries released changes; install published versions from npm. See [Releases](releases.md) for the release flow.

## Project tasks

The Product Owner decides scope, priority, labels, status, and cycle plans. An agent assigned a tracked task may update its status while working and mark it complete after the accepted work is verified. Other project-management changes need the Product Owner's approval. The Project Manager gathers requirements, maintains task records, and plans only the next cycle; it does not inspect or change product code. Linear authentication and the optional local `.linear-project` binding are not needed to build or test the public repository.

## Repository layout

```text
packages/            the library agent-ide-axi, and the packages below it, which run without Pi
src/extensions/      how Pi registers and shows the tools read and edit
src/plugins/         how Pi registers and shows bash, tmux, lsp and the processes
src/composite/       unified built-in registry and configuration loader
tests/integration/   umbrella real-Pi behavior tests
```

## Dependency rules

Packages inside this monorepo use `workspace:^`. pnpm links them to local source and release packaging converts the ranges.

Packages from other repositories use normal semver ranges. Local development mappings belong in `pnpm-workspace.yaml`, not in published manifests.

Do not commit machine-specific checkout paths or `file:` dependencies.

## Adding a built-in

A new built-in normally needs:

1. an independent extension entrypoint;
2. a public protocol contribution instead of a direct core dependency;
3. an entry in `src/composite/builtin-extensions.ts` with a stable ID and dependencies;
4. registration in the composite entrypoint when it is not handled by the built-in loader;
5. its ID in [configuration](./configuration.md);
6. behavior coverage at the narrowest useful level.

If a feature can live as an external extension, it does not need to become a bundled built-in.

## MCP servers in scripts of the codemode program

The codemode program can call the tools of other MCP servers. The program around the agent, such as Circus, writes the list of the servers into a file and gives its path in the variable `CODEMODE_MCP_SERVERS`. Without the variable there are no servers.

```json
{
  "version": 1,
  "servers": [
    {
      "id": "s1",
      "name": "docs",
      "note": "Pages of the team",
      "on": true,
      "url": "https://docs.example.com/mcp",
      "headers": {},
      "tools_off": ["delete-page"]
    },
    {
      "id": "s2",
      "name": "files",
      "on": false,
      "command": "files-server",
      "args": ["--read-only"],
      "env": {}
    }
  ]
}
```

- `id` names the file of the login and never changes. `name` is the name in scripts, where each character that is not a letter, a digit or `_` becomes `_`. It must not be the name of a function that is already in `tools`, such as `read` or `bash`.
- `note` tells the model what the server is for. The description of the tool has one line for each server that is on.
- `tools_off` has the names of the server for tools that scripts must not call.
- The other fields are those of an MCP server in Pi: `url` and `headers`, or `command`, `args`, `env` and `cwd`, and also `oauth`. `timeout` is the limit of one call in milliseconds. In Pi it is in seconds.

The program around the agent can also give scripts the own tools of the agent. It offers them as an MCP server and puts one entry of the same form into the variable `CODEMODE_AGENT_SERVER`. Each call of such a tool has the session of the agent in `_meta`, under the key `ai.opencode/sessionID`, if the agent tells it. The entry can also have `only_tools`, a list of names: then scripts have no other tools of this server. `check-agent-server` ends with code 0 if the server works and has these tools. Run it before you take the tools away from the model.

A script calls `tools.docs.find_page(input)`, and `api("docs")` returns the tools with their inputs. A tool with an output schema gives its structured value. Each other tool gives its text, or an array of blocks if the result has pictures. The program reads the list before each script. It connects to a server at the first use and keeps the connection until the process of the chat ends.

The logins are in the folder `logins` next to the list. Only the codemode program writes them. `logout` also deletes the login of a server that is not in the list any more, so call it after you remove a server. These commands are for the settings of the program around the agent. Each line of their output is a JSON object:

| Command                   | Output                                                                                                                |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `mcp-servers check <id>`  | `{"state":"ready","tools":[…],"login":true,"account":null}`, `{"state":"login"}` or `{"state":"failed","reason":"…"}` |
| `mcp-servers login <id>`  | `{"url":"…"}` for the browser, and then the line of `check`                                                           |
| `mcp-servers logout <id>` | nothing                                                                                                               |

An error of a server that a model or the settings get has no value from `headers`, `env`, the address or the login. The successful result of a tool is not changed.

## Codex on the engine of the codemode program

Codex has a script tool of its own, `exec`. It can give the scripts to another program with its option `--code-mode-host`. The command `codex` of the codemode program uses this on Linux, so the model has one script tool, with our functions and the tools of Codex:

- `codex <args>` stands in place of the program `codex`. For `app-server` it starts the real Codex with our engine, our description of `exec`, and without the own tools for commands and files. It passes all other commands on without a change. The variable `CODEMODE_CODEX` can have the command of the real Codex as a JSON array.
- `check-codex` runs one turn with a stand-in for the model and ends with code 0 if it works. Codex can change this option in each version, so run the check before you use `codex`. A success counts until the version of Codex or of this program changes.

Codex does not tell its client about its scripts. The program adds each script to the messages of the app-server as a call of the tool `codemode`, and takes out the calls that a script makes: `CODEMODE_CALLS_SOCKET` gets them. The code is in `packages/agent-ide-axi/src/codex`.

## Release the MCP server

`packages/agent-ide-axi` is the npm package `@alexshpunt/agent-ide`, an MCP server for agents without Pi. Circus installs the same program as `circus-codemode.tgz` from the GitHub release, with all dependencies for Linux x64. Its releases do not depend on those of `pi-agent-ide`.

1. Raise the version in `packages/agent-ide-axi/package.json` and bring the change to `main`.
2. Run **Release the MCP server** (`agent-ide-mcp-release.yml`) on `main`. It packs both files and uses the installed package on Linux, macOS and Windows. Then it waits for the approval of the `npm` environment, publishes, and creates the prerelease `codemode-v<version>`. With `publish: false` it only packs and checks, also on another branch.
3. Circus installs a fixed version. To give it the new one, put the address and the SHA-256 of `circus-codemode.tgz` into `install.mjs` of the agent host.

To check a local build, run `pnpm pack:mcp <file.tgz>`, install the file with `npm install -g`, and run `node scripts/check-mcp-package.ts agent-ide`.

The package is also the plugin `agent-ide` for Claude Code. `.claude-plugin/marketplace.json` in the root of this repository points to it on npm, so a new version of the package is a new version of the plugin. `claude-plugin.json` of the package has the server and the hooks. To try a local build in a real session, install the file into a folder and run `claude --plugin-dir <folder>/node_modules/@alexshpunt/agent-ide`. `node scripts/check-claude-plugin.ts` with the same folder runs the server and the hooks without Claude Code.

For Codex, the package has hooks in place of a plugin, because Codex installs a plugin from npm without its dependencies. The user puts them into `config.toml`, as the README of the package shows. `node scripts/check-codex-hooks.ts` with the folder of the package runs them without Codex.

The package is also a plugin for OpenCode: `src/opencode/plugin.ts` is its export `./server`. OpenCode loads it in Bun, so it starts the other programs of the package with `node`. To try a local build in a real session, put the folder of the installed package into `plugins` of `opencode.json`. `node scripts/check-opencode-plugin.ts` with the same folder calls its tool without OpenCode.

The Trusted Publisher of the package names this repository, the workflow `agent-ide-mcp-release.yml` and the environment `npm`. To set it again, run `npm trust github @alexshpunt/agent-ide --repo alexshpunt/agent-ide --file agent-ide-mcp-release.yml --env npm --allow-publish`.
