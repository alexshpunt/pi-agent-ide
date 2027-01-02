<p align="center">
  <img src="assets/banner.png" alt="Agent IDE" width="100%">
</p>

<h1 align="center">Agent IDE</h1>

<p align="center">Give your coding agent a real IDE: six functions that it already knows, language servers, linters, formatters, and the same work over SSH.</p>

<div align="center">

[![npm version](https://img.shields.io/npm/v/pi-agent-ide)](https://www.npmjs.com/package/pi-agent-ide)
[![npm downloads](https://img.shields.io/npm/dm/pi-agent-ide)](https://www.npmjs.com/package/pi-agent-ide)
[![CI status](https://github.com/alexshpunt/agent-ide/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/alexshpunt/agent-ide/actions/workflows/ci.yml)
[![MIT license](https://img.shields.io/npm/l/pi-agent-ide)](./LICENSE)

</div>

<div align="center">

[![Unit test count](https://img.shields.io/endpoint?url=https%3A%2F%2Fgist.githubusercontent.com%2Falexshpunt%2F0d28d39557e2a9976c4548e7737c102d%2Fraw%2Funit.json)](https://github.com/alexshpunt/agent-ide/actions/workflows/ci.yml)
[![Integration test count](https://img.shields.io/endpoint?url=https%3A%2F%2Fgist.githubusercontent.com%2Falexshpunt%2F0d28d39557e2a9976c4548e7737c102d%2Fraw%2Fintegration.json)](https://github.com/alexshpunt/agent-ide/actions/workflows/ci.yml)

</div>

<div align="center">

[![Explicit Edit Benchmark score](https://img.shields.io/endpoint?url=https%3A%2F%2Fhuggingface.co%2Fdatasets%2Falexshpunt%2Fexplicit-edit-benchmark%2Fresolve%2Fmain%2Fbadges%2Fpi-agent-ide-codemode.json)](https://huggingface.co/spaces/alexshpunt/benchmark-explorer?card=harness%3Api-agent-ide-codemode%40latest)

</div>

Ask your agent to explain Agent IDE or configure it for your workflow. For example: “Help me configure Agent IDE for my tasks.” The agent checks the available settings and asks whether to save changes for this project or globally.

To configure it yourself, read the [short settings guide](./docs/settings-help.md), run `/agent-ide-help`, or open `/agent-ide-settings` inside Pi.

## Summary

Agent IDE gives a coding agent six functions. A model already knows how to use them, so it needs no guide. The package `pi-agent-ide` adds them to the [Pi coding agent](https://pi.dev/). [Other agents](#other-agents) get them in Circus.

| Work                                                | Function                                                 |
| --------------------------------------------------- | -------------------------------------------------------- |
| Read files, folders, images, web pages and services | `read`                                                   |
| Create a file or replace all of its text            | `write`                                                  |
| Change files                                        | `edit` with a JavaScript function                        |
| Run commands, also Git, `rg` and `ast-grep`         | `bash`, or `powershell` on a Windows machine             |
| Control running programs                            | `tmux` with the commands of tmux                         |
| Find symbols and references, rename                 | `lsp` with the standard requests of the language servers |

The functions work in scripts. In Pi, the tool for these scripts is Codemode. They return ordinary JavaScript values, and a call that fails throws:

```js
const files = (await bash("rg -l oldName src")).output.trim().split("\n");
await edit(files, (texts) => texts.map((text) => text.replaceAll("oldName", "newName")));
const { output, exit_code } = await bash("npm test");
if (exit_code !== 0) text(output);
```

See [Tools](docs/tools.md) for all values and options.

### Errors come to the agent

After an edit, Agent IDE runs the formatter, the linter and the language server of the project. The agent gets one short line for each file and then only new errors. You see the complete diff and the counts of all findings.

### Edits do not lose the work of others

A write never replaces a text that the edit did not read. If another program changed the file, the function of the edit runs again on the new text. An edit of several files saves all of them or none.

### Services read like files

An extension can [add its own protocol](docs/extensions.md#texts-behind-addresses), and `read` and `edit` then work with its texts as with files. The integrations for [GitHub](https://github.com/alexshpunt/agent-ide/tree/main/integrations/github) and [Linear](https://github.com/alexshpunt/agent-ide/tree/main/integrations/linear) in this repository add `github:` and `linear:` for issues, pull requests, comments and documents.

### The same functions over SSH

`read`, `write`, `edit` and `lsp` take `ssh://target/path`, and `bash` takes it as its folder. Language servers, linters and formatters run on that machine with its own settings. This works with Linux and Windows machines.

SSH uses your existing OpenSSH authentication and host-key trust. The remote machine needs Python 3. No permanent agent is installed there. See [SSH configuration](docs/configuration.md#ssh-targets).

### Search by meaning

`rg` and `ast-grep` work in `bash` without an installation. You can also enable semantic search in `/agent-ide-settings` and choose ColGREP (the default) or Vera. Run `/semantic-index` in the project to create the local index. After that the agent uses the program of the engine in `bash`.

### Review edits against your own rules

Optional [Jev code review](docs/code-review.md) checks small saved diffs against natural-language YAML rules you supply. It delivers background hints without replacing normal diagnostics. A separately enabled skill helps turn your review feedback into proposed rules, saved only after confirmation. Both features are off by default.

### You see the work

You see the edits, diffs, errors, running commands and failures. Results of functions inside a script are hidden by default. Turn on **Show tool results from Codemode** in `/agent-ide-settings` to show them. Errors and the complete history stay available.

<div align="center">

[![User-facing process view for active terminal sessions](assets/summary/thumbs/user_terminal.png)](assets/summary/user_terminal.png)

</div>

### Other agents

Claude Code, Codex, OpenCode and every other agent that can start an MCP server get the same functions from the package [`@alexshpunt/agent-ide`](https://github.com/alexshpunt/agent-ide/tree/main/packages/agent-ide-axi#readme):

```bash
# Claude Code
claude plugin marketplace add alexshpunt/agent-ide
claude plugin install agent-ide@agent-ide

# OpenCode
opencode plugin add @alexshpunt/agent-ide

# The other agents
npm install -g @alexshpunt/agent-ide
```

In Claude Code you also see the diffs, and a background command that ends wakes Claude. The page of the package tells how to connect the other agents and how to switch off their own tools for the same work. [Circus](https://github.com/alexshpunt/circus-app), a desktop window for coding agents, has the functions already: turn them on in its settings, on the page **Tools**.

### Work across languages and platforms

Formatting, linting and language-server support follows the tools and the configuration of each project.

Windows and WSL are first-class supported environments alongside Linux. Run `/agent-ide-doctor` to see the exact capabilities available on the current machine.

### Built through data-driven development

Agent IDE is developed through daily use on real software and measured with the [Explicit Edit Benchmark](https://github.com/alexshpunt/explicit-edit-benchmark). The badge tracks the [Codemode-enabled profile](https://huggingface.co/spaces/alexshpunt/benchmark-explorer?card=harness%3Api-agent-ide-codemode%40latest), with native Codemode. [Earlier observations without Codemode](https://huggingface.co/spaces/alexshpunt/benchmark-explorer?card=harness%3Api-agent-ide%40latest) remain separate. A profile's badge appears after its first accepted observation; not every release has a run. All observations are available in the [published dataset](https://huggingface.co/datasets/alexshpunt/explicit-edit-benchmark).

The project is also used to develop itself. Weak interactions, missing affordances, and agent failure modes appear in real work instead of remaining theoretical. Problems are fixed as they are found, and the tools evolve through regular releases.

Agent IDE is experimental and under active development. Interfaces and behavior may change.

## Installation

Install [Pi](https://pi.dev/) **1.5.2 or newer** first, then install the package `pi-agent-ide` from npm. Development and integration tests use Pi 1.5.2. Older hosts are rejected with an upgrade message.

```bash
pi install npm:pi-agent-ide
```

Or install it directly from GitHub:

```bash
pi install git:github.com/alexshpunt/agent-ide
```

To pin a Git installation, append a release tag or commit. To try the package for one session without adding it to your settings:

```bash
pi -e npm:pi-agent-ide
```

Pi packages run with your full system permissions. Review the package before installing it.

npm 12 and newer skip the install scripts of dependencies you have not approved and list the skipped packages in an `install-scripts` notice at the end of `pi install`. npm 11.16 and later 11.x releases print the same notice but still run the scripts. All entries in that notice can stay unapproved. The terminal sessions of `bash` and `tmux` use the prebuilt `node-pty` binaries for Linux, macOS and Windows on x64 and arm64; the Linux binaries need glibc 2.28 or newer.

## Update from 1.x

Version 2.0 replaces more than 20 tools with the six functions. Before you update, install Pi 1.5.2 or newer.

- If a prompt or a skill names a tool of 1.x, change it. The [table in the changelog](./CHANGELOG.md#upgrading-from-1x) gives the replacement for each tool.
- Settings of removed modules have no effect. You do not have to delete them.
- If `/reload` does not complete the update, Agent IDE tells you to restart Pi.

## Check project tools

Agent IDE includes formatter, linter, and LSP mappings. It discovers each tool from the project that owns the file, including project-local binaries and commands on your `PATH`. Settings from one project do not leak into another.

Start Pi in your project directory, then run:

```text
/agent-ide-doctor
```

Doctor reports the effective project, global, and built-in mappings, their source layers and commands, and the real probe results. It also checks search, Git, and optional Chrome or Chromium support for browser-rendered web reads.

Doctor shows its report before changing anything. If project evidence points to a different installed tool, it can write a project-only override under `.pi/pi-agent-ide/`. It never changes global or built-in configuration. Native files such as `eslint.config.js`, `.clang-format`, and `pyproject.toml` remain unchanged.

For a configured remote project, use `/agent-ide-doctor ssh://target/path`. Target checks use that machine's tools and settings; suggested overrides stay in that remote project.

Run `/agent-ide-doctor` again after installing or changing project tools. For configuration paths, precedence, and command flags, see [Configuration](./docs/configuration.md#doctor).

## Customization

Agent IDE follows Pi's permissive, YOLO-style default: the agent can use the tools without asking for approval at every step. You can make it as strict as your work requires.

- [Settings](./docs/configuration.md) control modules, project mappings, and presentation.
- [File hooks](./docs/user-hooks.md) can inspect, change, or deny reads and edits.
- [Extensions](./docs/extensions.md) can add addresses, formatters, linters, checks of the doctor, and settings.

<div align="center">

[![Agent IDE settings](assets/summary/thumbs/settings.png)](assets/summary/settings.png)

</div>

## Feedback and contributions

Agent IDE is used actively in real development, but I can only reproduce the models, tools, environments, and workflows available to me. Everyone works differently, and I cannot find or cover every case on my own.

If something breaks, behaves badly, or does not fit your workflow, please [open an issue](https://github.com/alexshpunt/agent-ide/issues). Bug reports, ideas, questions, and pull requests are welcome.

When Agent IDE hits an internal error, a panel above the editor names it and offers a prefilled issue with the error, its stack and the versions. **Open issue** opens the GitHub form, **Copy report** copies the same text, **Close** hides the panel, and **Don't show again** turns these panels off. The buttons take clicks in fullscreen mode; `/agent-ide-problem open|copy|close|off` does the same anywhere. Nothing is sent until you submit the issue yourself. The panel also appears after Pi restarts from a crash caused by Agent IDE. A module that fails to load is skipped, and the other modules keep working. Turn the panels off or on again with the **Problem reports** setting in `/agent-ide-settings`.

## Documentation

| Document                                   | Contents                                                          |
| ------------------------------------------ | ----------------------------------------------------------------- |
| [Tools](./docs/tools.md)                   | The functions, their values and options                           |
| [Settings guide](./docs/settings-help.md)  | Choosing settings, scope, saving and output presentation          |
| [Configuration](./docs/configuration.md)   | Project tools, SSH targets, Doctor, and presentation settings     |
| [SSH guide](./docs/agent-guides/ssh.md)    | Setup of a target and work on it                                  |
| [File hooks](./docs/user-hooks.md)         | Inspect, change, or deny reads and edits                          |
| [Writing extensions](./docs/extensions.md) | Addresses, resolvers, toolchain plugins, and settings             |
| [Architecture](./docs/architecture.md)     | Module boundaries, protocols, and the umbrella extension          |
| [Development](./docs/development.md)       | Checkout setup, tests, and package builds                         |
| [Releases](./docs/releases.md)             | Nightly builds, release candidates, verification, and publication |

## License

[MIT](./LICENSE)
