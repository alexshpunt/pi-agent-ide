import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";

import { type Chat, openChat } from "#src/codemode/chat.ts";
import type { ScriptResult } from "#src/codemode/run-script.ts";
import type { NestedCallListener } from "#src/codemode/script-host.ts";

const errors: unknown[] = [];
let folder: string;
let chat: Chat;
let count = 0;

beforeAll(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), "codemode-chat-"));
  await writeFile(path.join(folder, "notes.txt"), "one\ntwo\n");
  chat = await openChat({
    cwd: folder,
    sessionId: path.basename(folder),
    onError: (error) => errors.push(error),
  });
});

afterAll(async () => {
  await chat.close();
  await rm(folder, { recursive: true, force: true });
  if (errors.length > 0) throw new AggregateError(errors, "The modules reported errors");
});

function run(
  code: string,
  options: { signal?: AbortSignal; listener?: NestedCallListener } = {},
): Promise<ScriptResult> {
  return chat.run({ id: `script-${++count}`, code, ...options });
}

function textOf({ content }: ScriptResult): string {
  return content
    .map((item) => (item.type === "text" ? item.text : `[${item.mimeType}]`))
    .join("\n");
}

test("a script reads, changes and creates files and runs commands in the folder of the chat", async () => {
  const result = await run(`
    await edit("notes.txt", (text) => text.replace("two", "three"));
    await write("new.txt", "new\\n");
    const { output, exit_code } = await bash("cat notes.txt; exit 3");
    return { output, exit_code, folder: await read("."), text: await read("new.txt") };
  `);

  expect(result.isError).toBe(false);
  const [value] = result.content;
  expect(JSON.parse(value?.type === "text" ? value.text : "")).toEqual({
    output: "one\nthree\n",
    exit_code: 3,
    folder: ["new.txt", "notes.txt"],
    text: "new\n",
  });
  expect(await readFile(path.join(folder, "notes.txt"), "utf8")).toBe("one\nthree\n");
});

test("only a script that succeeds changes the store", async () => {
  await run('store("kept", [1])');
  await run('store("kept", [2]); throw new Error("no")');
  expect(textOf(await run('return load("kept")'))).toBe("[1]");
});

test("a failed script tells its error and the calls that it made", async () => {
  const result = await run('await bash("true"); missing()');
  expect(result.isError).toBe(true);
  expect(textOf(result)).toMatch(/missing[\s\S]*bash \(ok\)/);
});

test("a wrong input of a tool is an error in the script and does not run the tool", async () => {
  expect(
    textOf(await run("try { await tools.bash({}) } catch (error) { return error.message }")),
  ).toContain("bash");
});

test("a cancelled script stops, and the next result tells about its command", async () => {
  const controller = new AbortController();
  const result = await run(
    'await bash("sleep 30", { name: "slow" }); await write("late.txt", "")',
    {
      signal: controller.signal,
      listener: {
        started: () => setTimeout(() => controller.abort(new Error("stop")), 300),
        ended: () => undefined,
      },
    },
  );
  expect(result.isError).toBe(true);
  expect(textOf(result)).toContain("stop");

  const next = textOf(await run('await tmux("kill-session -t slow"); return await read(".")'));
  expect(next).toContain("slow");
  expect(next).not.toContain("late.txt");
});

test("two scripts run at the same time", async () => {
  const both = await Promise.all([
    run(
      'await bash("for i in $(seq 100); do [ -e second ] && exit; sleep 0.1; done; exit 1"); return "first"',
    ),
    run('await bash("touch second"); return "second"'),
  ]);
  expect(both.map(textOf)).toEqual(["first", "second"]);
});

test("the listener gets each nested call with the script that made it", async () => {
  const calls: string[] = [];
  const result = await run('await bash("true"); await read("missing.txt").catch(() => 0)', {
    listener: {
      started: ({ toolName, scriptId, id }) => {
        expect(id.startsWith(`${scriptId}/`)).toBe(true);
        calls.push(`start ${toolName}`);
      },
      ended: ({ toolName }, { status }) => calls.push(`${status} ${toolName}`),
    },
  });
  expect(result.isError).toBe(false);
  expect(calls).toEqual(["start bash", "ok bash", "start read", "error read"]);
});

test(
  "the end of a background command comes with the next result",
  { timeout: 30_000 },
  async () => {
    // A command that ends at once gives its output directly.
    const started = await run('return await bash("sleep 5; echo finished", { background: true })');
    expect(textOf(started)).not.toContain("finished");
    let text = "";
    await expect
      .poll(async () => (text = textOf(await run("return 1"))), { timeout: 20_000, interval: 500 })
      .toContain("finished");
    expect(text.endsWith("1")).toBe(true);
    expect(textOf(await run("return 1"))).toBe("1");
  },
);

test("a large image comes within the limits of the models", async () => {
  const { PhotonImage } = await import("@silvia-odwyer/photon-node");
  const image = new PhotonImage(new Uint8Array(3000 * 1000 * 4).fill(200), 3000, 1000);
  await writeFile(path.join(folder, "wide.png"), image.get_bytes());
  image.free();

  const { content } = await run('image(await read("wide.png"))');
  const picture = content.find((item) => item.type === "image");
  if (picture === undefined) throw new Error("The result has no image");
  const shown = PhotonImage.new_from_byteslice(Buffer.from(picture.data, "base64"));
  expect([shown.get_width(), shown.get_height()]).toEqual([2000, 667]);
  shown.free();
});

test("a file gets the output that is too long for the result", async () => {
  const result = await run(
    '// @options: {"max_output_tokens": 100}\nreturn "x".repeat(5000) + "end"',
  );
  const text = textOf(result);
  expect(text.length).toBeLessThan(700);
  const file = /\S+\.txt/.exec(text)?.[0] ?? "";
  expect(await readFile(file, "utf8")).toBe(`${"x".repeat(5000)}end`);
  await rm(file);
});

test("a script replaces a file that an earlier script created and the formatter changed", async () => {
  const project = path.join(folder, "formatted");
  await mkdir(path.join(project, ".pi/pi-agent-ide"), { recursive: true });
  const code = 'const fs = require("fs"); fs.appendFileSync(process.argv[1], "// formatted\\n")';
  await writeFile(
    path.join(project, ".pi/pi-agent-ide/formatters.json"),
    JSON.stringify({
      version: 1,
      formatters: {
        fixture: {
          extensions: [".fixture"],
          run: { command: [process.execPath, "-e", code, "{file}"] },
          output: "in-place",
        },
      },
    }),
  );
  const formatted = await openChat({
    cwd: project,
    sessionId: "formatted",
    onError: (error) => errors.push(error),
  });
  try {
    const write = (value: string) =>
      formatted.run({ id: value, code: `return write("a.fixture", "${value}\\n")` });
    await write("first");
    expect(await readFile(path.join(project, "a.fixture"), "utf8")).toBe("first\n// formatted\n");
    expect(textOf(await write("second"))).toMatch(/^true/u);
    // Another program changed it, and the script did not see that.
    await writeFile(path.join(project, "a.fixture"), "foreign\n");
    expect((await write("third")).isError).toBe(true);
    expect(await readFile(path.join(project, "a.fixture"), "utf8")).toBe("foreign\n");
  } finally {
    await formatted.close();
  }
}, 60_000);
