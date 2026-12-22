import { appendFile, mkdtemp, open, readFile, rm, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createContentRunner,
  CONTENT_FILE_HEAD_BYTES,
  type ContentConverter,
} from "pi-agent-resource";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import { remoteLocation } from "#src/backend/identity.ts";
import { SshBackendRegistry } from "#src/backend/registry.ts";
import { createSshResourceResolver } from "#src/backend/resource-resolver.ts";
import { startSshFixture, type SshFixture } from "./support/ssh-fixture.ts";

/** Larger than any read that loads a file's bytes may be. */
const LARGE = 40 * 1024 * 1024;
/** The first bytes of a file that the fixture converter takes. */
const MAGIC = "FIXTURE-DATA\n";
/** Arguments that a shell or an option parser on the target would change. */
const ARGUMENTS = ["-v", "--", "two words", `'one' "two"`, "$HOME; & `id` | *", "café ü 漢", ""];

/** Takes files that start with {@link MAGIC} and describes them with `program` on their machine. */
function fixtureConverter(program: string): ContentConverter {
  return {
    id: "fixture",
    description: "fixture",
    tryConvert: () => Promise.resolve({ kind: "not-handled" }),
    async tryConvertRemoteFile(file, context) {
      if (!Buffer.from(file.head).toString("latin1").startsWith(MAGIC))
        return { kind: "not-handled" };
      const result = await file.run(program, (nativePath) => [...ARGUMENTS, nativePath], {
        signal: context.signal,
        maxBytes: 4096,
      });
      const report =
        result === undefined
          ? { missing: true, machine: file.machine, size: file.size }
          : {
              code: result.exitCode,
              arguments: JSON.parse(Buffer.from(result.stdout).toString("utf8")) as unknown,
            };
      return { kind: "converted", content: [{ type: "text", text: JSON.stringify(report) }] };
    },
  };
}

/** A file of `size` bytes that starts with {@link MAGIC}; the rest is a hole and takes no space. */
async function fixtureFile(file: string, size: number): Promise<void> {
  const handle = await open(file, "w", 0o644);
  try {
    await handle.write(MAGIC);
    await handle.truncate(size);
  } finally {
    await handle.close();
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("a content converter for files on an SSH target", () => {
  let fixture: SshFixture | undefined;
  let scratch: string | undefined;
  let received = "";

  beforeAll(async () => {
    scratch = await mkdtemp(path.join(os.tmpdir(), "pi-ide-ssh-converter-"));
    // Programs on the target: one reports its arguments, one records its process and never ends.
    const report = path.join(scratch, "fixture-report");
    await writeFile(
      report,
      "#!/usr/bin/env python3\nimport json, sys\nsys.stdout.write(json.dumps(sys.argv[1:]))\n",
    );
    const hang = path.join(scratch, "fixture-hang");
    await writeFile(
      hang,
      '#!/bin/sh\nfor last; do :; done\necho $$ > "$last.pid"\nexec sleep 300\n',
    );
    fixture = await startSshFixture({ "fixture-report": report, "fixture-hang": hang });
    // A relay between the client and sshd that records every byte the server sends.
    received = path.join(scratch, "received");
    const relay = path.join(scratch, "relay.mjs");
    await writeFile(
      relay,
      `import { appendFileSync } from "node:fs";
import net from "node:net";
const [host, port, log] = process.argv.slice(2);
const socket = net.connect(Number(port), host);
process.stdin.pipe(socket);
socket.on("data", (chunk) => {
  appendFileSync(log, chunk.length + "\\n");
  process.stdout.write(chunk);
});
socket.on("close", () => process.stdout.end(() => process.exit(0)));
`,
    );
    await appendFile(
      fixture.config,
      `  ProxyCommand "${process.execPath}" "${relay}" %h %p "${received}"\n`,
    );
  }, 60_000);
  afterAll(async () => {
    await fixture?.stop();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });

  function target(): SshFixture {
    if (!fixture) throw new Error("No SSH fixture");
    return fixture;
  }

  async function receivedBytes(): Promise<number> {
    const log = await readFile(received, "utf8");
    return log.split("\n").reduce((total, line) => total + Number(line), 0);
  }

  /** Read a file of the fixture through the SSH resolver and the content converters. */
  async function read(file: string, program = "fixture-report", signal?: AbortSignal) {
    const runner = createContentRunner({ provider: "filesystem", capability: "read" });
    runner.register({ target: runner.target, converter: fixtureConverter(program), priority: 150 });
    runner.register({
      target: runner.target,
      priority: 200,
      converter: {
        id: "text",
        description: "text",
        tryConvert: ({ bytes }) =>
          Promise.resolve({
            kind: "converted",
            content: [{ type: "text", text: Buffer.from(bytes).toString("utf8") }],
          }),
      },
    });
    const registry = new SshBackendRegistry([
      { id: "box", host: "fixture", workspace: target().workspace, configFile: target().config },
    ]);
    const { source } = remoteLocation("box", path.join(target().workspace, file));
    const context = { cwd: "/", ...(signal === undefined ? {} : { signal }) };
    const resolved = await createSshResourceResolver(registry, runner, "read").tryResolve(
      source,
      context,
    );
    if (resolved.kind !== "resolved") throw new Error(`Not resolved: ${resolved.kind}`);
    const content = await resolved.resource.read?.(context);
    const block = content?.[0];
    if (block?.type !== "text") throw new Error("Expected text content");
    return block.text;
  }

  test("runs a program on the file with its arguments unchanged, without transferring it", async () => {
    const name = `-take 'one' "two" $HOME; café.bin`;
    await fixtureFile(path.join(target().workspace, name), LARGE);
    await writeFile(received, "");

    const text = await read(name);

    expect(JSON.parse(text)).toEqual({
      code: 0,
      arguments: [...ARGUMENTS, path.join(target().workspace, name)],
    });
    expect(await receivedBytes()).toBeGreaterThan(CONTENT_FILE_HEAD_BYTES);
    expect(await receivedBytes()).toBeLessThan(256 * 1024);
  });

  test("tells the converter that the target has no such program, without transferring the file", async () => {
    await fixtureFile(path.join(target().workspace, "take.bin"), LARGE);
    await writeFile(received, "");

    const text = await read("take.bin", "fixture-absent");

    expect(JSON.parse(text)).toMatchObject({ missing: true, size: LARGE });
    expect(JSON.parse(text)).toHaveProperty("machine", expect.stringContaining("box"));
    expect(await receivedBytes()).toBeLessThan(256 * 1024);
  });

  test("stops the program on the target when the read is cancelled", async () => {
    await fixtureFile(path.join(target().workspace, "slow.bin"), 1024);
    const pidFile = path.join(target().workspace, "slow.bin.pid");
    const controller = new AbortController();
    const reading = read("slow.bin", "fixture-hang", controller.signal);
    const settled = reading.then(
      () => "resolved",
      () => "rejected",
    );
    const pid = await vi.waitFor(
      async () => {
        const recorded = Number(await readFile(pidFile, "utf8"));
        expect(recorded).toBeGreaterThan(0);
        return recorded;
      },
      { timeout: 10_000 },
    );
    expect(alive(pid)).toBe(true);

    controller.abort();

    expect(await settled).toBe("rejected");
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5_000 });
  }, 60_000);

  test("reads a file that no converter takes as before", async () => {
    const source = "plain text\n";
    await writeFile(path.join(target().workspace, "note.txt"), source);

    expect(await read("note.txt")).toBe(source);
  });

  test("keeps the read limit for a large file that no converter takes", async () => {
    const file = path.join(target().workspace, "large.bin");
    await writeFile(file, "");
    await truncate(file, LARGE);

    await expect(read("large.bin")).rejects.toMatchObject({ code: "CONTENT_LIMIT" });
  });
});
