import {
  appendFile,
  chmod,
  mkdtemp,
  open,
  readFile,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createContentRunner, CONTENT_FILE_HEAD_BYTES } from "pi-agent-resource";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import { remoteLocation } from "#src/backend/identity.ts";
import { SshBackendRegistry } from "#src/backend/registry.ts";
import { createSshResourceResolver } from "#src/backend/resource-resolver.ts";
import { mediaToolSupport } from "#src/plugins/pi-agent-ide-media/src/capabilities.ts";
import { createMediaMetadataConverter } from "#src/plugins/pi-agent-ide-media/src/metadata-converter.ts";
import { startSshFixture, type SshFixture } from "./support/ssh-fixture.ts";

const converter = createMediaMetadataConverter(() => ({
  route: "test/model",
  support: mediaToolSupport(undefined),
}));
/** Larger than any read that loads a file's bytes may be. */
const LARGE = 40 * 1024 * 1024;

/** A 16-bit mono WAV of `size` bytes whose silence is a hole, so it takes no disk space. */
async function sparseWave(file: string, size: number): Promise<void> {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(size - 8, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(48_000, 24);
  header.writeUInt32LE(96_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(size - 44, 40);
  const handle = await open(file, "w", 0o644);
  try {
    await handle.write(header);
    await handle.truncate(size);
  } finally {
    await handle.close();
  }
}

/** Read a file of the fixture as `ssh://<id>/…` through the SSH resolver and content converters. */
async function read(fixture: SshFixture, file: string, signal?: AbortSignal, id = "box") {
  const runner = createContentRunner({ provider: "filesystem", capability: "read" });
  runner.register({ target: runner.target, converter, priority: 150 });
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
    { id, host: "fixture", workspace: fixture.workspace, configFile: fixture.config },
  ]);
  const { source } = remoteLocation(id, path.join(fixture.workspace, file));
  const context = { cwd: "/", ...(signal === undefined ? {} : { signal }) };
  const resolved = await createSshResourceResolver(registry, runner, "read").tryResolve(
    source,
    context,
  );
  if (resolved.kind !== "resolved") throw new Error(`Not resolved: ${resolved.kind}`);
  const content = await resolved.resource.read?.(context);
  const block = content?.[0];
  if (block?.type !== "text") throw new Error("Expected text content");
  return { source, text: block.text };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("read of a media file on an SSH target", () => {
  let fixture: SshFixture | undefined;
  let scratch: string | undefined;
  let received = "";
  beforeAll(async () => {
    fixture = await startSshFixture();
    scratch = await mkdtemp(path.join(os.tmpdir(), "pi-ide-ssh-media-"));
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

  test("describes a file over the read limit like a local one, without transferring it", async () => {
    // Shell syntax, both quotes, non-ASCII and a leading dash must all reach ffprobe as one argument.
    const name = `-take 'one' "two" $HOME; café.wav`;
    const file = path.join(target().workspace, name);
    await sparseWave(file, LARGE);
    await writeFile(received, "");

    const remote = await read(target(), name);

    expect(await receivedBytes()).toBeGreaterThan(CONTENT_FILE_HEAD_BYTES);
    expect(await receivedBytes()).toBeLessThan(256 * 1024);
    const local = await converter.tryConvertFile?.(
      {
        source: remote.source,
        path: file,
        size: LARGE,
        head: (await readFile(file)).subarray(0, CONTENT_FILE_HEAD_BYTES),
      },
      {},
    );
    expect(local).toEqual({ kind: "converted", content: [{ type: "text", text: remote.text }] });
    expect(remote.text).toContain("pcm_s16le");
  });

  test("reads text named .ts as text", async () => {
    // Also the sync bytes of an MPEG transport stream, at every packet boundary.
    const source = `${"G".padEnd(187, "x")}\n`.repeat(3);
    await writeFile(path.join(target().workspace, "module.ts"), source);

    expect((await read(target(), "module.ts")).text).toBe(source);
  });

  test("keeps the read limit for a large file that is not media", async () => {
    const file = path.join(target().workspace, "large.bin");
    await writeFile(file, "");
    await truncate(file, LARGE);

    await expect(read(target(), "large.bin")).rejects.toMatchObject({ code: "CONTENT_LIMIT" });
  });
});

test("names the type, size and machine of a media file when the target has no ffprobe", async () => {
  // A PATH that has the interpreter of the file worker and nothing else.
  const programs = await mkdtemp(path.join(os.tmpdir(), "pi-ide-ssh-path-"));
  let fixture: SshFixture | undefined;
  try {
    await chmod(programs, 0o755);
    await symlink("/usr/bin/python3", path.join(programs, "python3"));
    fixture = await startSshFixture({}, {}, undefined, { systemPath: programs });
    await sparseWave(path.join(fixture.workspace, "take.wav"), LARGE);

    const { text } = await read(fixture, "take.wav", undefined, "media-box");

    for (const fact of ["audio/wav", String(LARGE), "media-box", "ffprobe"])
      expect(text.split("\n")[1]).toContain(fact);
  } finally {
    await fixture?.stop();
    await rm(programs, { recursive: true, force: true });
  }
}, 60_000);

test("cancelling a read stops ffprobe on the target", async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "pi-ide-ssh-probe-"));
  let fixture: SshFixture | undefined;
  try {
    // An ffprobe that records its process next to the file and never answers.
    const ffprobe = path.join(scratch, "ffprobe");
    await writeFile(
      ffprobe,
      '#!/bin/sh\nfor last; do :; done\necho $$ > "$last.pid"\nexec sleep 300\n',
    );
    fixture = await startSshFixture({ ffprobe });
    await sparseWave(path.join(fixture.workspace, "take.wav"), 1024);
    const pidFile = path.join(fixture.workspace, "take.wav.pid");
    const controller = new AbortController();
    const reading = read(fixture, "take.wav", controller.signal);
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
  } finally {
    await fixture?.stop();
    await rm(scratch, { recursive: true, force: true });
  }
}, 60_000);
