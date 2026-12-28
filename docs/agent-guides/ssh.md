# SSH

## Set up a target

1. Read `.pi/pi-agent-ide/ssh.json` in the project and reuse a matching target. Create the file if it is missing, keeping other targets. Use the global `~/.pi/agent/pi-agent-ide/ssh.json` (or `$PI_CODING_AGENT_DIR/pi-agent-ide/ssh.json`) only when the user asks.
2. Take the host from the user's request and the OpenSSH config. Ask only for what you can't find, such as the remote workspace path. Keys, passwords and host keys stay in OpenSSH. Don't print credentials or turn off host-key checks; ask before changing authentication or trusting a new host key.
3. Check access with local bash: `ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10 HOST 'pwd; python3 --version'` (add `-F <config>` for a custom config). For a native Windows host, run `py -3 --version` instead; the `python3` command there is often the Microsoft Store alias, not Python. The target needs Python 3. If this fails, fix SSH access first: a target record can't fix authentication.
4. Add a record with a short unique `id` (such as `vps`), the OpenSSH `host` alias (optionally `user@alias`) and an absolute `workspace`. For a native Windows host, add `"os": "windows"` and give the workspace with its drive, such as `C:/Users/name`; Linux is the default. A host reached through WSL is a Linux target. Optional `configFile` points to an OpenSSH config, relative to `ssh.json`.
5. Reload Pi extensions (the reload tool, or ask the user for `/reload`). Then read `docs:ssh` again to see the configured workspaces.
6. Verify with `read` on the `ssh://` workspace. Also run a command with that SSH `cwd`: `hostname; pwd` with `bash` on a Linux target, or `hostname` with `powershell` on a Windows target. A plain `ssh` command succeeding does not prove IDE access.

```json
{
  "targets": [
    { "id": "vps", "host": "vps", "workspace": "/root" },
    { "id": "win", "host": "win", "workspace": "C:/Users/name", "os": "windows" }
  ]
}
```

Keep machine-specific targets out of shared Git history unless the user asks.

## Work on a target

- `read`, `write`, `edit` and `lsp` take `ssh://<target>/<absolute path>`. `bash` for Linux targets and `powershell` for Windows targets take it as `cwd`. The workspace is only the base for relative paths, not a sandbox.
- Copy files between machines with `scp` or `rsync` in `bash`.
- `web:ssh://<target>/https://…` loads a page from the target. Plain URLs load on this machine.
- The target needs its own programs: `rg`, Git, the language servers, formatters and linters, and Node with `playwright-core` and Chromium for pages that need a browser. `/agent-ide-doctor ssh://<target>/<path>` checks them. Nothing is installed automatically.
- When an error says that nothing ran on the target, a retry is safe. When the effect is unknown, check the target first.

## Windows targets

- Name files with their drive: `ssh://win/C:/Users/name/file.txt`.
- A file that is read-only or open in another process cannot be replaced. The error says so and nothing changes.
- Set `PI_AGENT_IDE_BROWSER_PATH` in the environment of the target only to override the discovery of the browser.
- Some language servers notice changes that other programs made only after the file is opened again.
