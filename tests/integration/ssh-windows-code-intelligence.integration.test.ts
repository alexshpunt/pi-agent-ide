import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { runScripts } from "#integration/support/run-script.ts";
import { selectedDirections, startTargetFixture } from "#integration/support/ssh-target-fixture.ts";
import { remoteLocation } from "agent-ide-axi/backend/identity";

// Point this at a target directory with TypeScript and typescript-language-server installed
// under node_modules. ast-grep must also be on the Windows SSH account's PATH.
const helpersRoot = process.env.PI_SSH_WINDOWS_HELPERS_ROOT;

test.skipIf(
  !helpersRoot || !selectedDirections().some((direction) => direction.endsWith(">windows")),
)(
  "the TypeScript server of a Windows machine finds symbols and reports the errors of an edit",
  async () => {
    if (!helpersRoot) throw new Error("PI_SSH_WINDOWS_HELPERS_ROOT is required");
    const fixture = await startTargetFixture("windows");
    const base = path.resolve(".tmp/ssh-windows-code-intelligence");
    await mkdir(base, { recursive: true });
    const cwd = await mkdtemp(path.join(base, "workspace-"));
    const project = "Project with spaces";
    const file = "greeting #1.ts";
    const note = remoteLocation(
      "fixture",
      fixture.canonical(`${project}/${file}`),
      "windows",
    ).source;
    const missingProject = "Missing server project";
    const unavailable = remoteLocation(
      "fixture",
      fixture.canonical(`${missingProject}/missing.lpt1286`),
      "windows",
    ).source;
    const code = [
      "export function helloOwner(): number {",
      "  const value = 1; // café",
      "  console.log(value);",
      "  return value;",
      "}",
      "",
    ].join("\n");
    const command = "pi-ide-fixture-missing-lpt1286";
    try {
      await fixture.put(
        `${project}/tsconfig.json`,
        JSON.stringify({ compilerOptions: { strict: true } }),
      );
      await fixture.put(`${project}/${file}`, code);
      await fixture.put(`${missingProject}/missing.lpt1286`, "export const missingOwner = true;\n");

      // Install just a wrapper in the fixture, so built-in discovery and launch both
      // need its native node_modules/.bin entry and .CMD from PATHEXT.
      const bin = fixture.canonical(`${project}/node_modules/.bin`).slice(1);
      const cli = path.win32.join(
        helpersRoot,
        "node_modules",
        "typescript-language-server",
        "lib",
        "cli.mjs",
      );
      const relative = path.win32.relative(bin, cli);
      if (path.win32.isAbsolute(relative))
        throw new Error("Fixture and helpers must be on the same drive");
      await fixture.put(
        `${project}/node_modules/.bin/typescript-language-server.cmd`,
        `@echo off\r\nset dp0=%~dp0\r\nset _prog=node\r\n"%_prog%" "%dp0%\\${relative}" %*\r\n`,
      );
      await fixture.put(
        `${missingProject}/.pi/pi-agent-ide/lsp-servers.json`,
        JSON.stringify({
          version: 1,
          servers: {
            missing: {
              command: [command],
              rootMarkers: [],
              languages: { typescript: { extensions: [".lpt1286"] } },
              capabilities: ["diagnostics"],
            },
          },
        }),
      );
      const { run, outputs, failed } = await runScripts({
        testFile: import.meta.filename,
        cwd,
        disabled: ["ide.formatter", "ide.lint"],
        targets: [fixture.target],
        timeoutMs: 240_000,
        scripts: [
          `const symbols = await lsp("textDocument/documentSymbol", { textDocument: { uri: ${JSON.stringify(note)} } });
text(symbols.map(({ name }) => name).join(" "));
await edit(${JSON.stringify(note)}, text => text.replace("value = 1", 'value = "1"'));`,
          'await bash("sleep 30");',
          `await lsp("textDocument/documentSymbol", { textDocument: { uri: ${JSON.stringify(unavailable)} } });`,
        ],
      });
      expect(failed, outputs.join("\n")).toEqual([false, false, true]);
      expect(outputs[0]).toContain("helloOwner");
      expect(JSON.stringify(run.providerRequests.at(-1)?.messages)).toContain("2322");
      expect(outputs[2]).toContain(command);
    } finally {
      await fixture.stop();
      await rm(cwd, { recursive: true, force: true });
    }
  },
  300_000,
);
