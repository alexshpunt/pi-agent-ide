import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test } from "vitest";

import { extractMedia, MediaToolMissingError } from "./index.ts";

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function scratch(): Promise<{ root: string; source: string }> {
  const root = await mkdtemp(join(tmpdir(), "pi-media-unit-"));
  roots.push(root);
  const source = join(root, "source.bin");
  await writeFile(source, "not media");
  return { root, source };
}

test("an empty PATH names the missing ffprobe and how to install FFmpeg", async () => {
  const { root, source } = await scratch();
  await expect(
    extractMedia(
      { source, startSeconds: 0, durationSeconds: 1 },
      { env: { PATH: "" }, tempDirectory: root },
    ),
  ).rejects.toMatchObject({ name: "MediaToolMissingError", program: "ffprobe" });
  await expect(
    extractMedia(
      { source, startSeconds: 0, durationSeconds: 1 },
      { env: { PATH: "" }, tempDirectory: root },
    ),
  ).rejects.toThrow(MediaToolMissingError);
  expect(await readdir(root)).toEqual(["source.bin"]);
});

test.skipIf(process.platform === "win32")(
  "a missing ffmpeg is named when ffprobe succeeds",
  async () => {
    const { root, source } = await scratch();
    const bin = join(root, "bin");
    await import("node:fs/promises").then((fs) => fs.mkdir(bin));
    const fakeProbe = join(bin, "ffprobe");
    await writeFile(
      fakeProbe,
      `#!${process.execPath}\n` +
        `process.stdout.write(JSON.stringify({format:{start_time:"0",duration:"1"},` +
        `streams:[{codec_type:"audio",start_time:"0",duration:"1"}]}));\n`,
    );
    await chmod(fakeProbe, 0o755);
    await expect(
      extractMedia(
        { source, startSeconds: 0, durationSeconds: 1 },
        { env: { PATH: bin }, tempDirectory: root },
      ),
    ).rejects.toMatchObject({ name: "MediaToolMissingError", program: "ffmpeg" });
  },
);

test.skipIf(process.platform === "win32")(
  "records a too short gap when an overlapping clip encodes to under 400 bytes",
  async () => {
    const { root, source } = await scratch();
    const bin = join(root, "bin");
    await mkdir(bin);
    const fakeProbe = join(bin, "ffprobe");
    await writeFile(
      fakeProbe,
      `#!${process.execPath}\n` +
        `process.stdout.write(JSON.stringify({format:{start_time:"0",duration:"1"},` +
        `streams:[{codec_type:"audio",start_time:"0",duration:"1"}]}));\n`,
    );
    const fakeFfmpeg = join(bin, "ffmpeg");
    await writeFile(
      fakeFfmpeg,
      `#!${process.execPath}\nprocess.stdout.write(Buffer.alloc(399));\n`,
    );
    await chmod(fakeProbe, 0o755);
    await chmod(fakeFfmpeg, 0o755);
    const result = await extractMedia(
      { source, startSeconds: 0, durationSeconds: 1 },
      { env: { PATH: bin }, tempDirectory: root },
    );
    expect(result.audio).toBeNull();
    expect(result.coverage.gaps.filter((gap) => gap.media === "audio")).toEqual([
      { media: "audio", reason: "too short" },
    ]);
  },
);
