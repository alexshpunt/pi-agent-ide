import { appendFile, chown, link, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { expect, test } from "vitest";

import { withTempWorkspace } from "#integration/support/pi-runtime/fixtures.ts";
import { runScripts } from "#integration/support/run-script.ts";
import { startSshFixture } from "#integration/support/ssh-fixture.ts";

const onlyFiles = ["ide.lsp", "ide.lint", "ide.formatter"];

async function withSsh(
  programs: Record<string, string>,
  work: (machine: {
    cwd: string;
    root: string;
    file: (name: string) => string;
    put: (name: string, content: string | Buffer) => Promise<void>;
    config: string;
    targets: { id: string; host: string; workspace: string; configFile: string }[];
  }) => Promise<void>,
) {
  const fixture = await startSshFixture(programs, {
    PI_CODING_AGENT_DIR: "{workspace}/agent-home",
  });
  const { workspace, config } = fixture;
  try {
    await withTempWorkspace((cwd) =>
      work({
        cwd,
        root: `ssh://fixture${workspace}`,
        file: (name) => path.join(workspace, name),
        put: async (name, content) => {
          const { uid, gid } = await stat(workspace);
          await writeFile(path.join(workspace, name), content);
          await chown(path.join(workspace, name), uid, gid);
        },
        config,
        targets: [{ id: "fixture", host: "fixture", workspace, configFile: config }],
      }),
    );
  } finally {
    await fixture.stop();
  }
}

test("one connection to a slow machine creates, reads and edits files and keeps their inodes", async () => {
  await withSsh({}, async ({ cwd, root, file, put, config, targets }) => {
    await appendFile(config, 'Match exec "sleep 3"\n');
    await put("note.txt", "before\n");
    await link(file("note.txt"), file("alias.txt"));
    const { ino } = await stat(file("note.txt"));
    await put("bytes.bin", Buffer.from([0, 255, 239, 187, 191, 13, 10, 65]));
    const ssh = path.join(cwd, "bin/ssh");
    const { outputs, failed } = await runScripts({
      testFile: import.meta.filename,
      cwd,
      targets,
      disabled: onlyFiles,
      files: {
        "bin/ssh": '#!/bin/sh\nprintf "call\\n" >> "$SSH_CALL_LOG"\nexec /usr/bin/ssh "$@"\n',
        "local.txt": "from here\n",
      },
      environment: {
        PATH: `${path.dirname(ssh)}:${process.env.PATH ?? ""}`,
        SSH_CALL_LOG: path.join(cwd, "calls"),
      },
      scripts: [
        `await bash("chmod +x bin/ssh");`,
        `const root = ${JSON.stringify(root)};
await write(root + "/new/first.txt", await read("local.txt"));
await edit(root + "/note.txt", text => text.replace("before", "after"));
text(await read(root + "/new/first.txt"));
text(Array.from(await read(root + "/bytes.bin")).join());`,
      ],
    });
    expect(failed, outputs.join("\n")).toEqual([false, false]);
    expect(outputs[1]).toContain("from here");
    expect(outputs[1]).toContain("0,255,239,187,191,13,10,65");
    expect(await readFile(file("new/first.txt"), "utf8")).toBe("from here\n");
    expect(await readFile(file("alias.txt"), "utf8")).toBe("after\n");
    expect((await stat(file("note.txt"))).ino).toBe(ino);
    expect((await readFile(path.join(cwd, "calls"), "utf8")).trim().split("\n")).toHaveLength(1);
  });
}, 150_000);

test("hooks of the user apply to the files of another machine", async () => {
  await withSsh({}, async ({ cwd, root, file, put, targets }) => {
    await put("a.txt", "one\n");
    await put("locked.txt", "secret\n");
    const { outputs } = await runScripts({
      testFile: import.meta.filename,
      cwd,
      targets,
      disabled: onlyFiles,
      extensions: ["tests/integration/support/hooks-extension.ts"],
      scripts: [
        `const root = ${JSON.stringify(root)};
for (const work of [
  () => read(root + "/locked.txt"),
  () => edit(root + "/locked.txt", () => "changed\\n"),
]) await work().then(value => text("DONE " + value), error => text("STOP " + error.message));
await edit(root + "/a.txt", text => text.replace("one", "two"));`,
      ],
    });
    expect(outputs[0]?.match(/^STOP /gmu), outputs[0]).toHaveLength(2);
    expect(outputs[0]).not.toContain("secret");
    expect(await readFile(file("locked.txt"), "utf8")).toBe("secret\n");
    expect(await readFile(file("a.txt"), "utf8")).toBe("two\n");
    expect(await readFile(path.join(cwd, "hooks.log"), "utf8")).toContain(
      'edit a.txt ["one\\n","two\\n"]',
    );
  });
}, 90_000);

test("an edit runs the formatter, the linter and the language server of the machine of the file", async () => {
  await withSsh({}, async ({ cwd, root, file, targets }) => {
    const upper = "import pathlib,sys; print(pathlib.Path(sys.argv[1]).read_text().upper(),end='')";
    const lint =
      "import json,pathlib,sys; p=pathlib.Path(sys.argv[1]); print(json.dumps({'diagnostics':[{'file':str(p),'line':1,'column':1,'severity':'error','message':'Owned lint '+p.read_text().strip()}]}))";
    const extensions = [".fixture"];
    const settings = {
      formatters: {
        owned: {
          extensions,
          run: { command: ["python3", "-c", upper, "{file}"] },
          output: "stdout",
        },
      },
      linters: {
        owned: {
          extensions,
          check: { command: ["python3", "-c", lint, "{file}"] },
          diagnostics: { format: "pi-json" },
        },
      },
      servers: {
        owned: {
          command: ["python3", "{project}/server.py"],
          rootMarkers: [],
          languages: { fixture: { extensions } },
          capabilities: ["diagnostics"],
        },
      },
    };
    const { outputs, failed, run } = await runScripts({
      testFile: import.meta.filename,
      cwd,
      targets,
      files: {
        "server.py": await readFile("tests/integration/fixtures/lsp-owner-server.py", "utf8"),
      },
      scripts: [
        `const root = ${JSON.stringify(root)};
const settings = ${JSON.stringify(settings)};
await write(root + "/server.py", await read("server.py"));
for (const [file, key] of [["formatters", "formatters"], ["linters", "linters"], ["lsp-servers", "servers"]])
  await write(root + "/.pi/pi-agent-ide/" + file + ".json", JSON.stringify({ version: 1, [key]: settings[key] }));`,
        `await write(${JSON.stringify(`${root}/note.fixture`)}, "before\\n");`,
        `await bash("sleep 12");`,
      ],
    });
    expect(failed, outputs.join("\n")).toEqual([false, false, false]);
    expect(await readFile(file("note.fixture"), "utf8")).toBe("BEFORE\n");
    const seen = JSON.stringify(run.providerRequests.at(-1)?.messages);
    expect(seen).toContain("Owned lint BEFORE");
    expect(seen).toContain("Owned diagnostic snapshot");
  });
}, 120_000);

test("a write whose answer is lost says that its result is not known", async () => {
  await withSsh(
    { python3: path.resolve("tests/integration/fixtures/ssh-drop-reply.py") },
    async ({ cwd, root, put, targets }) => {
      await put("drop-owned.txt", "before\n");
      const { outputs, failed } = await runScripts({
        testFile: import.meta.filename,
        cwd,
        targets,
        disabled: onlyFiles,
        scripts: [
          `await edit(${JSON.stringify(`${root}/drop-owned.txt`)}, text => text === "before\\n" ? "after\\n" : text + "twice\\n");`,
          `return await read(${JSON.stringify(`${root}/drop-owned.txt`)});`,
        ],
      });
      expect(failed, outputs.join("\n")).toEqual([true, false]);
      expect(outputs[0]).toMatch(/unknown|may have/iu);
      expect(outputs[1]).toContain("after");
      expect(outputs[1]).not.toContain("twice");
    },
  );
}, 120_000);
