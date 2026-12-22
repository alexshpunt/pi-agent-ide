import { once } from "node:events";
import { copyFile, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { expect, test } from "vitest";
import { requiredValue } from "pi-agent-invariant";
import { withTempWorkspace } from "#integration/support/pi-runtime/fixtures.ts";
import {
  ASTRA,
  carriesMedia,
  makeVideo,
  mediaParts,
  OTHER,
  outputParts,
  outputText,
  sessionText,
  startFakeCodex,
  startPi,
  toolNames,
  writeAgentDir,
  type FakeCodex,
  type PiProcess,
} from "#integration/support/media-route.ts";

const watchCall = (id: string) => ({
  calls: [{ id, name: "watch", arguments: { source: "clip.mp4", duration: 1 } }],
});

interface Fixture {
  readonly cwd: string;
  readonly agentDir: string;
  readonly sessionDir: string;
  readonly fake: FakeCodex;
  readonly pi: PiProcess;
}

async function withMediaSession(
  run: (fixture: Fixture) => Promise<void>,
  extensions: readonly { path: string; first?: boolean }[] = [],
  setup: (cwd: string) => Promise<void> = async () => {},
): Promise<void> {
  await withTempWorkspace(async (cwd) => {
    const agentDir = path.join(cwd, "agent");
    const sessionDir = path.join(cwd, "sessions");
    await makeVideo(path.join(cwd, "clip.mp4"), 3);
    await setup(cwd);
    const fake = await startFakeCodex();
    await writeAgentDir(agentDir, fake.url);
    const pi = await startPi({
      cwd,
      agentDir,
      sessionDir,
      extensions: extensions.map((item) => ({ ...item, path: path.resolve(cwd, item.path) })),
    });
    try {
      await run({ cwd, agentDir, sessionDir, fake, pi });
    } finally {
      await pi.stop();
      fake.server.close();
    }
  });
}

const noBytesIn = async ({ sessionDir, agentDir, pi }: Fixture): Promise<void> => {
  const written = `${await sessionText(sessionDir)}\n${await sessionText(agentDir)}\n${pi.output()}`;
  expect(written).not.toMatch(/base64,[A-Za-z0-9+/]{100}/);
  expect(written).not.toContain("data:audio/mpeg;base64,");
  expect(written).not.toContain("data:image/jpeg;base64,");
};

test("after a provider rejects media the next turn succeeds without it", async () => {
  await withMediaSession(async (fixture) => {
    const { fake, pi } = fixture;
    fake.replies.push(watchCall("call_bad"), {
      error: { status: 400, message: "Invalid value: unsupported audio payload" },
    });
    await pi.prompt("Watch the clip.");
    expect(fake.requests).toHaveLength(2);
    expect(carriesMedia(requiredValue(fake.requests[1]))).toBe(true);

    await pi.prompt("Are you there?");
    expect(fake.requests).toHaveLength(3);
    const next = requiredValue(fake.requests[2]);
    expect(carriesMedia(next)).toBe(false);
    expect(mediaParts(outputParts(next, "call_bad"))).toEqual({ frames: [], audio: [] });
    await noBytesIn(fixture);
  });
}, 180_000);

test("a retried request carries the media again", async () => {
  await withMediaSession(async ({ agentDir, fake, cwd, sessionDir }) => {
    await writeAgentDir(agentDir, fake.url, 1);
    const pi = await startPi({ cwd, agentDir, sessionDir });
    try {
      fake.replies.push(watchCall("call_one"), {
        error: { status: 503, message: "Service overloaded" },
      });
      await pi.prompt("Watch the clip.");
      expect(fake.requests).toHaveLength(3);
      const retried = requiredValue(fake.requests[2]);
      expect(outputParts(retried, "call_one")).toEqual(
        outputParts(requiredValue(fake.requests[1]), "call_one"),
      );
      expect(carriesMedia(retried)).toBe(true);
    } finally {
      await pi.stop();
    }
  });
}, 180_000);

test("media goes only to a route that takes it, through model switch, fork and compaction", async () => {
  await withMediaSession(async (fixture) => {
    const { fake, pi } = fixture;
    fake.replies.push(watchCall("call_one"));
    await pi.prompt("Watch the clip.");
    expect(mediaParts(outputParts(requiredValue(fake.requests[1]), "call_one")).audio).toHaveLength(
      1,
    );

    await pi.command({ type: "set_model", ...OTHER });
    await pi.prompt("Still there?");
    const other = requiredValue(fake.requests.at(-1));
    expect(carriesMedia(other)).toBe(false);
    expect(toolNames(other)).not.toContain("watch");
    expect(toolNames(other)).not.toContain("listen");

    await pi.command({ type: "set_model", ...ASTRA });
    await pi.prompt("And now?");
    const back = requiredValue(fake.requests.at(-1));
    expect(toolNames(back)).toEqual(expect.arrayContaining(["watch", "listen"]));
    expect(mediaParts(outputParts(back, "call_one")).audio).toHaveLength(1);

    const messages = (await pi.command({ type: "get_fork_messages" })) as {
      messages: { entryId: string }[];
    };
    await pi.command({ type: "fork", entryId: requiredValue(messages.messages.at(-1)).entryId });
    await pi.prompt("Another branch.");
    expect(fake.requests.at(-1)?.raw).toContain("call_one");

    await pi.command({ type: "compact" });
    const before = fake.requests.length;
    await pi.prompt("After compaction.");
    expect(fake.requests.length).toBe(before + 1);
    expect(carriesMedia(requiredValue(fake.requests.at(-1)))).toBe(false);
    await noBytesIn(fixture);
  });
}, 180_000);

test("a reload forgets the media and keeps the session usable", async () => {
  await withMediaSession(
    async (fixture) => {
      const { fake, pi } = fixture;
      fake.replies.push(watchCall("call_one"));
      await pi.prompt("Watch the clip.");
      await pi.prompt("/reload-now");
      await pi.prompt("After reload.");
      const after = requiredValue(fake.requests.at(-1));
      expect(carriesMedia(after)).toBe(false);
      expect(outputText(after, "call_one")).toContain("clip.mp4");

      fake.replies.push(watchCall("call_two"));
      await pi.prompt("Watch it again.");
      const again = requiredValue(fake.requests.at(-1));
      expect(mediaParts(outputParts(again, "call_two")).frames).toHaveLength(2);
      expect(mediaParts(outputParts(again, "call_one")).frames).toHaveLength(0);
      await noBytesIn(fixture);
    },
    [{ path: "reload.ts" }],
    (cwd) =>
      writeFile(
        path.join(cwd, "reload.ts"),
        'export default (pi) => pi.registerCommand("reload-now", { handler: (_a, ctx) => ctx.reload() });\n',
      ),
  );
}, 180_000);

test("an unsupported route has no media tools and read says the media was not delivered", async () => {
  await withMediaSession(async ({ cwd, fake, pi }) => {
    await writeFile(path.join(cwd, "code.ts"), "export const answer = 42;\n");
    await pi.command({ type: "set_model", ...OTHER });
    fake.replies.push({
      calls: [
        { id: "call_media", name: "read", arguments: { path: "clip.mp4" } },
        { id: "call_code", name: "read", arguments: { path: "code.ts" } },
      ],
    });
    await pi.prompt("Read both.");
    const request = requiredValue(fake.requests.at(-1));
    expect(toolNames(request)).not.toContain("watch");
    expect(toolNames(request)).not.toContain("listen");
    expect(carriesMedia(request)).toBe(false);
    const media = outputText(request, "call_media");
    expect(media).toContain("640x360");
    // The result names the route that cannot take the media.
    expect(media).toContain(`${OTHER.provider}/${OTHER.modelId}`);
    // A TypeScript file has the extension of an MPEG transport stream and is still text.
    expect(outputText(request, "call_code")).toContain("export const answer = 42;");
  });
}, 180_000);

test("an installed listen extension keeps working and is named to the user in either load order", async () => {
  const prototype = `import { Type } from "typebox";
export default (pi) => pi.registerTool({ name: "listen", label: "Listen", description: "prototype",
  parameters: Type.Object({ source: Type.String() }),
  execute: async () => ({ content: [{ type: "text", text: "from-the-prototype" }] }) });
`;
  for (const first of [true, false])
    await withMediaSession(
      async ({ fake, pi }) => {
        fake.replies.push({
          calls: [{ id: "call_listen", name: "listen", arguments: { source: "clip.mp4" } }],
        });
        await pi.prompt("Listen.");
        const request = requiredValue(fake.requests.at(-1));
        expect(outputText(request, "call_listen")).toContain("from-the-prototype");
        expect(toolNames(request)).toContain("watch");
        expect(carriesMedia(request)).toBe(false);
        expect(pi.output()).toContain("listen.ts");
      },
      [{ path: "listen.ts", first }],
      (cwd) => writeFile(path.join(cwd, "listen.ts"), prototype),
    );
}, 180_000);

test("read of a local or HTTP media file on the media route points to the tools", async () => {
  await withMediaSession(async ({ cwd, fake, pi }) => {
    const bytes = await readFile(path.join(cwd, "clip.mp4"));
    const files = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "video/mp4" });
      response.end(bytes);
    });
    files.listen(0, "127.0.0.1");
    await once(files, "listening");
    const address = files.address();
    if (!address || typeof address === "string") throw new Error("Missing file server address");
    try {
      fake.replies.push({
        calls: [
          { id: "call_local", name: "read", arguments: { path: "clip.mp4" } },
          {
            id: "call_url",
            name: "read",
            arguments: { path: `http://127.0.0.1:${address.port}/clip.mp4` },
          },
        ],
      });
      await pi.prompt("Read both.");
      const request = requiredValue(fake.requests.at(-1));
      for (const id of ["call_local", "call_url"]) {
        const text = outputText(request, id);
        expect(text).toContain(`${bytes.byteLength} bytes`);
        expect(text).toContain("640x360");
        expect(text).toContain("watch");
        expect(text).toContain("listen");
        expect(text).not.toContain(`${ASTRA.provider}/${ASTRA.modelId}`);
      }
    } finally {
      files.close();
    }
  });
}, 180_000);

test("read of a local media file over 2 GiB answers from its path without loading it", async () => {
  await withMediaSession(async ({ cwd, fake, pi }) => {
    // Sparse files: past the 2 GiB limit of Node's `readFile`, a few KiB on disk.
    const size = 2 ** 31 + 4096;
    const large = path.join(cwd, "large.mp4");
    const broken = path.join(cwd, "broken.mp4");
    await copyFile(path.join(cwd, "clip.mp4"), large);
    await writeFile(broken, "\u0000\u0000\u0000\u0018ftypisom\u0000\u0000\u0002\u0000NOT-AS-TEXT");
    await truncate(large, size);
    await truncate(broken, size);
    try {
      fake.replies.push({
        calls: [
          { id: "call_large", name: "read", arguments: { path: "large.mp4" } },
          { id: "call_broken", name: "read", arguments: { path: "broken.mp4" } },
        ],
      });
      await pi.prompt("Read both.");
      const request = requiredValue(fake.requests.at(-1));
      const text = outputText(request, "call_large");
      expect(text).toContain(`${size} bytes`);
      expect(text).toContain("640x360");
      const unparsed = outputText(request, "call_broken");
      expect(unparsed).toContain(`${size} bytes`);
      expect(unparsed).not.toContain("NOT-AS-TEXT");
      expect(carriesMedia(request)).toBe(false);
    } finally {
      await rm(large, { force: true });
      await rm(broken, { force: true });
    }
  });
}, 180_000);
