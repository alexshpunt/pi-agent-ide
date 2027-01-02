# Agent IDE for every agent

An MCP server that gives a coding agent an IDE: files, commands and language servers in one tool. It works with Claude Code, Codex, OpenCode and every other agent that can start an MCP server.

The agent writes short scripts with functions that it already knows:

```js
const files = (await bash("rg -l 'oldName' src")).output.trim().split("\n");
await edit(files, (texts) => texts.map((text) => text.replaceAll("oldName", "newName")));
return (await bash("npm test")).output.slice(-2000);
```

- **One script in place of many calls.** It can search, edit ten files, run the tests and return only the failed ones. The long output stays out of the context.
- **Feedback after each edit.** The formatter, the linter and the language server of the project run, and the agent gets only the new errors.
- **Edits do not lose the work of others.** If another program changed the file, the function of the edit runs again on the new text. An edit of several files saves all of them or none.
- **Terminals that stay.** Servers and watchers run in the background, and `tmux` reads them and types into them.
- **The same over SSH.** `read`, `edit` and `bash` also take `ssh://machine/path`.

For the [Pi coding agent](https://github.com/earendil-works/pi), install the package [pi-agent-ide](https://github.com/alexshpunt/agent-ide#readme) in place of this one. [Circus](https://github.com/alexshpunt/circus-app) has this server already.

## Install

You need Node.js 22 or later on Linux with glibc, macOS or Windows. For Claude Code, go directly to [its plugin](#claude-code).

```bash
npm install -g @alexshpunt/agent-ide
agent-ide check
```

`check` prints nothing when all is well. Then connect your agent.

> [!WARNING]
> Scripts run with your rights, without the sandbox of the agent. When you allow the tool, you allow all commands and all edits.

### Claude Code

Install the plugin. It brings its own copy of the program, so you can leave out `npm install`:

```bash
claude plugin marketplace add alexshpunt/agent-ide
claude plugin install agent-ide@agent-ide
```

Then allow the new tool and switch off the own tools of Claude Code for the same work, in `~/.claude/settings.json`:

```json
{
  "permissions": {
    "allow": ["mcp__plugin_agent-ide_scripts__codemode"],
    "deny": [
      "Bash",
      "PowerShell",
      "Monitor",
      "Read",
      "Write",
      "Edit",
      "NotebookEdit",
      "Glob",
      "Grep"
    ]
  }
}
```

With the plugin you see what each script changed, in color under its call:

```text
src/sum.js  +1 -1
2     let total = 0;
3 -   for (const item of items) total -= item;
3 +   for (const item of items) total += item;
4     return total;
```

The plugin also wakes Claude when a background command ends, when the output has a line that Claude waits for, and when new errors appear. `claude -p` stays open until its background commands end.

If you added the MCP server by hand before, remove it with `claude mcp remove --scope user agent-ide`. Two copies give Claude the same tool twice.

### Codex

In `~/.codex/config.toml`:

```toml
[features]
shell_tool = false

[mcp_servers.agent_ide]
command = "agent-ide"
args = ["mcp"]
default_tools_approval_mode = "approve"
tool_timeout_sec = 3600
```

Codex keeps its own `apply_patch`. To have all edits go through Agent IDE, add to `~/.codex/AGENTS.md`: "Edit files only with the tool codemode."

### OpenCode

In `~/.config/opencode/opencode.json`:

```json
{
  "mcp": {
    "agent-ide": { "type": "local", "command": ["agent-ide", "mcp"] }
  },
  "tools": {
    "bash": false,
    "read": false,
    "write": false,
    "edit": false,
    "apply_patch": false,
    "grep": false,
    "glob": false,
    "list": false,
    "execute": false,
    "opencode_*": false,
    "automation_*": false
  }
}
```

Without `execute`, OpenCode shows its tools for sessions and automations one by one. The last two lines hide them. Leave them out if you use these tools.

### Other agents

Most of them take this form:

```json
{
  "mcpServers": {
    "agent-ide": { "command": "agent-ide", "args": ["mcp"] }
  }
}
```

- If the agent does not find the command on Windows, use the command `cmd` with the arguments `/c`, `agent-ide`, `mcp`.
- If the agent can switch off its own tools for files and commands, do it. With two sets of tools, a model often takes the old one.
- If calls end too early, raise the time limit of the server in the settings of the agent.

Without an installation, `npx -y @alexshpunt/agent-ide mcp` also works. The first start then downloads the package, and some agents do not wait so long.

## Limits

- Only the plugin for Claude Code wakes the agent and shows diffs. In other agents, the agent hears about the end of a background command with the result of its next script, or it waits for it in a script.
- Language servers, linters and formatters come from your project and your machine. A feature without its program is off.

## Settings

The settings are the same files as in Pi Agent IDE, in `.pi/pi-agent-ide/` of the project and in `~/.pi/agent/pi-agent-ide/` for all projects. See [Configuration](https://github.com/alexshpunt/agent-ide/blob/main/docs/configuration.md). Set `PI_CODING_AGENT_DIR` to use another folder than `~/.pi/agent`.

## Update and remove

```bash
npm install -g @alexshpunt/agent-ide@latest
npm uninstall -g @alexshpunt/agent-ide
```

For the plugin:

```bash
claude plugin marketplace update agent-ide
claude plugin update agent-ide@agent-ide
claude plugin uninstall agent-ide@agent-ide
```

If something breaks, please [open an issue](https://github.com/alexshpunt/agent-ide/issues).
