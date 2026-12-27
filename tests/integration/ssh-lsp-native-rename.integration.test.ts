import { PiIntegrationTest } from "#integration/support/pi-runtime/native-pi-coding-agent-test.ts";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, expect, test } from "vitest";
import {
  assistantMessage,
  getToolExecution,
  getToolResultText,
  testArtifactsDir,
  text,
  toolCall,
} from "#integration/support/pi-runtime/native-pi-coding-agent-test.ts";
import { enableNativeCodemode } from "#integration/support/pi-runtime/fixtures.ts";
import { forceStandaloneIntegrationFile } from "#integration/support/pi-runtime/standalone.ts";
import { startSshFixture } from "#integration/support/ssh-fixture.ts";
import { SshBackend } from "#src/backend/ssh.ts";

const restore = forceStandaloneIntegrationFile();
afterAll(restore);

test("the TypeScript server of an SSH target finds references and renames them there", async () => {
  const fixture = await startSshFixture({}, { PI_CODING_AGENT_DIR: "{workspace}/agent-home" });
  const base = path.resolve(".tmp/ssh-lsp-native-rename");
  await mkdir(base, { recursive: true });
  const cwd = await mkdtemp(path.join(base, "workspace-"));
  const backend = new SshBackend({
    id: "fixture",
    host: "fixture",
    workspace: fixture.workspace,
    configFile: fixture.config,
  });
  const root = `ssh://fixture${fixture.workspace}`;
  const note = 'export function greet(value: string): string { return value + " café"; }\r\n';
  const reference =
    'import { greet } from "./note";\r\nexport function caller(): string { return greet("owned"); }\r\n';
  try {
    const version = await backend.execute(
      "typescript-language-server",
      ["--version"],
      fixture.workspace,
    );
    expect(version.exitCode).toBe(0);
    expect(version.stdout.toString("utf8").trim()).toMatch(/^\d+\.\d+\.\d+$/u);
    for (const [name, content] of Object.entries({
      "note.ts": note,
      "reference.ts": reference,
      "tsconfig.json": JSON.stringify({
        compilerOptions: { strict: true, noEmit: true, target: "ES2022", module: "ESNext" },
        include: ["*.ts"],
      }),
      "start-server.sh":
        'printf "%s\\n" "$$" > "$1/server.pid"\nexec typescript-language-server --stdio\n',
      ".pi/pi-agent-ide/lsp-servers.json": JSON.stringify({
        version: 1,
        servers: {
          owned: {
            command: ["/bin/sh", "{project}/start-server.sh", "{project}"],
            rootMarkers: ["tsconfig.json"],
            requireRootMarker: true,
            languages: { typescript: { extensions: [".ts"] } },
            capabilities: ["diagnostics"],
          },
        },
      }),
    }))
      await backend.write(`${fixture.workspace}/${name}`, Buffer.from(content), null);
    await writeFile(path.join(cwd, "note.ts"), note);
    await writeFile(path.join(cwd, "reference.ts"), reference);
    await mkdir(path.join(cwd, ".pi/pi-agent-ide"), { recursive: true });
    await writeFile(
      path.join(cwd, ".pi/pi-agent-ide/ssh.json"),
      JSON.stringify({ targets: [backend.target] }),
    );
    await writeFile(
      path.join(cwd, ".pi/pi-agent-ide/extensions.json"),
      JSON.stringify({
        noAnimations: true,
        noPostProcessing: true,
        disabled: ["ide.ast", "ide.formatter", "ide.lint", "ide.debugger", "ide.diagnostics"],
      }),
    );
    const inspect = [
      "import json,pathlib,sys",
      "root=int(pathlib.Path(sys.argv[1]).read_text()); pending=[root]; pids=[]",
      "while pending:",
      " p=pending.pop(); d=pathlib.Path('/proc')/str(p)",
      " if not d.exists(): continue",
      " pids.append(p); pending.extend(map(int,(d/'task'/str(p)/'children').read_text().split()))",
      "print('OWNED_LSP_PIDS='+json.dumps(sorted(pids)))",
    ].join("\n");
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    const command = `python3 -c ${quote(inspect)} ${quote(`${fixture.workspace}/server.pid`)}`;
    await enableNativeCodemode(cwd);
    const script = `const textDocument = { uri: ${JSON.stringify(`${root}/note.ts`)} };
const position = { line: 0, character: 16 };
const places = await lsp("textDocument/references", { textDocument, position, context: { includeDeclaration: true } });
await edit(await lsp("textDocument/rename", { textDocument, position, newName: "welcome" }));
const inspected = await tools.bash({ command: ${JSON.stringify(command)}, cwd: ${JSON.stringify(root)} });
text("places: " + places.map(({ uri }) => uri).join(" ") + "\\n" + inspected.output);
await tools.delete({ path: inspected.session });`;
    const run = await new PiIntegrationTest({
      testName: "ssh-lsp-native-rename",
      artifactsDir: testArtifactsDir(import.meta.filename, path.resolve(".tmp/test-runs")),
      cwd,
      rawMode: false,
      isolateUserResources: true,
      extensions: [path.resolve("src/pi-agent-ide.ts"), "builtin:codemode"],
      tools: ["codemode", "lsp", "edit", "bash", "delete"],
      timeoutMs: 90000,
      conversation: [
        assistantMessage([
          toolCall({ id: "native", name: "codemode", arguments: { code: script } }),
        ]),
        assistantMessage([text("Renamed on the target.")]),
      ],
    }).run("Rename greet on the SSH target.");
    const output = getToolResultText(run, "native");
    expect(getToolExecution(run, "native").isError, output).toBe(false);
    // The declaration, the import and the call.
    const places = /^places: (.*)$/mu.exec(output)?.[1];
    expect(places?.split(" ").map((uri) => path.posix.basename(uri))).toEqual([
      "note.ts",
      "reference.ts",
      "reference.ts",
    ]);
    for (const [file, content] of Object.entries({ "note.ts": note, "reference.ts": reference })) {
      const { bytes } = await backend.read(`${fixture.workspace}/${file}`);
      expect(bytes.toString("utf8")).toBe(content.replaceAll("greet", "welcome"));
      expect(await readFile(path.join(cwd, file), "utf8")).toBe(content);
    }
    const marker = /OWNED_LSP_PIDS=(\[[\d, ]+\])/u.exec(output);
    if (!marker?.[1]) throw Error("No exact native language-server tree was recorded");
    const pids: unknown = JSON.parse(marker[1]);
    if (
      !Array.isArray(pids) ||
      pids.length < 3 ||
      !pids.every((pid) => Number.isSafeInteger(pid) && Number(pid) > 0)
    )
      throw Error("Expected the installed server and its native workers");
    const gone = await backend.execute(
      "python3",
      [
        "-c",
        "import os,sys; assert all(not os.path.exists('/proc/'+p) for p in sys.argv[1:]); print('OWNED_LSP_GONE')",
        ...pids.map(String),
      ],
      fixture.workspace,
    );
    expect(gone.exitCode, gone.stderr.toString("utf8")).toBe(0);
    expect(gone.stdout.toString("utf8")).toContain("OWNED_LSP_GONE");
  } finally {
    await fixture.stop();
    await rm(cwd, { recursive: true, force: true });
  }
  await expect(readFile(path.join(fixture.root, "sshd.pid"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await expect(readFile(`/proc/${fixture.serverPid}/stat`)).rejects.toMatchObject({
    code: "ENOENT",
  });
}, 120000);
