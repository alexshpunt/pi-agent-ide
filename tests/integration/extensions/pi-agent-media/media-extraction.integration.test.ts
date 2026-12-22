import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterAll, beforeAll, expect, test } from "vitest";

import {
  extractMedia,
  MediaDecodeError,
  MediaDecodeTimeoutError,
  MediaDownloadLimitError,
  MediaOutputLimitError,
} from "pi-agent-media";

const run = promisify(execFile);
const scratchRoot = await mkdtemp(join(tmpdir(), "pi-media-integration-"));
const fixtures = join(scratchRoot, "fixtures");
const tempRoot = join(scratchRoot, "temp");

async function ffmpeg(args: string[]): Promise<void> {
  await run("ffmpeg", ["-v", "error", "-y", ...args], { maxBuffer: 8 * 1024 * 1024 });
}

async function ffprobeJson(args: string[]): Promise<unknown> {
  const { stdout } = await run("ffprobe", ["-v", "error", "-of", "json", ...args]);
  return JSON.parse(stdout) as unknown;
}

const paths = {
  av: join(fixtures, "av.mp4"),
  vfr: join(fixtures, "vfr.mkv"),
  rotated: join(fixtures, "rotated.mp4"),
  offset: join(fixtures, "offset.mp4"),
  silent: join(fixtures, "silent.mp4"),
  audio: join(fixtures, "audio.mp3"),
  slow: join(fixtures, "slow.mp4"),
};

let avBytes: Buffer;
let server: Server;
let baseUrl: string;
const hits = new Map<string, number>();

beforeAll(async () => {
  await import("node:fs/promises").then((fs) => fs.mkdir(fixtures, { recursive: true }));
  await ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=160x120:rate=10:duration=4",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=44100:duration=4",
    "-map",
    "0:v",
    "-map",
    "1:a",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-shortest",
    paths.av,
  ]);
  await ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=160x120:rate=10:duration=3",
    "-vf",
    "setpts='if(lt(N,10),N/10,if(lt(N,20),1+(N-10)*0.13,2.3+(N-20)*0.07))/TB'",
    "-fps_mode",
    "vfr",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-f",
    "matroska",
    paths.vfr,
  ]);
  await ffmpeg(["-display_rotation", "90", "-i", paths.av, "-t", "2", "-c", "copy", paths.rotated]);
  await ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=160x120:rate=10:duration=3",
    "-itsoffset",
    "1",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=44100:duration=2",
    "-map",
    "0:v",
    "-map",
    "1:a",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    paths.offset,
  ]);
  await ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=160x120:rate=10:duration=1",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    paths.silent,
  ]);
  await ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=44100:duration=2",
    "-c:a",
    "libmp3lame",
    "-b:a",
    "96k",
    paths.audio,
  ]);
  await ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=1280x720:rate=25:duration=20",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-crf",
    "35",
    "-pix_fmt",
    "yuv420p",
    paths.slow,
  ]);
  avBytes = await readFile(paths.av);

  server = createServer((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    hits.set(pathname, (hits.get(pathname) ?? 0) + 1);
    if (pathname === "/video") {
      response.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": avBytes.length });
      response.end(avBytes);
    } else if (pathname === "/redirect") {
      response.writeHead(302, { Location: "/video" });
      response.end();
    } else if (pathname === "/over") {
      response.writeHead(200, { "Content-Type": "video/mp4" });
      for (let i = 0; i < 20; i += 1) response.write(Buffer.alloc(512, i));
      response.end();
    } else if (pathname === "/playlist.m3u8") {
      response.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
      response.end(
        `#EXTM3U\n#EXTINF:1,\nhttp://127.0.0.1:${(server.address() as { port: number }).port}/secret.mp4\n`,
      );
    } else if (pathname === "/secret.mp4") {
      response.writeHead(200, { "Content-Type": "video/mp4" });
      response.end(avBytes);
    } else if (pathname === "/slow-stream") {
      response.writeHead(200, { "Content-Type": "video/mp4" });
      let sent = 0;
      const timer = setInterval(() => {
        if (response.destroyed) return clearInterval(timer);
        response.write(Buffer.alloc(512));
        sent += 1;
        if (sent === 100) {
          clearInterval(timer);
          response.end();
        }
      }, 20);
      request.on("close", () => clearInterval(timer));
    } else {
      response.writeHead(404);
      response.end("missing");
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Server has no port");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error === undefined ? resolve() : reject(error))),
  );
  await rm(scratchRoot, { recursive: true, force: true });
});

test("returns frames with sample time and real PTS apart and audio of the same interval", async () => {
  const result = await extractMedia(
    { source: paths.av, startSeconds: 1.5, durationSeconds: 2, fps: 2 },
    { tempDirectory: tempRoot },
  );
  expect(result.frames).toHaveLength(4);
  expect(result.frames.map((frame) => frame.sampleTimeSeconds)).toEqual([1.5, 2, 2.5, 3]);
  for (const [index, frame] of result.frames.entries()) {
    expect(frame.ptsSeconds).toBeCloseTo(1.5 + index * 0.5, 3);
    expect(frame.ptsOffsetSeconds).toBeCloseTo(frame.ptsSeconds - frame.sampleTimeSeconds, 6);
    expect(frame.mediaType).toBe("image/jpeg");
    expect([...frame.bytes.subarray(0, 2)]).toEqual([0xff, 0xd8]);
  }
  expect(result.audio).not.toBeNull();
  expect(result.audio?.mediaType).toBe("audio/mpeg");
  expect(result.audio?.startSeconds).toBe(1.5);
  expect(result.audio?.durationSeconds).toBeCloseTo(2, 2);
  expect(result.coverage.gaps).toEqual([]);
  expect(result.coverage.decoded.frameCount).toBe(4);
  expect(result.coverage.decoded.audioSeconds).toBeCloseTo(2, 2);
});

test("keeps real PTS apart from sampling times on a variable frame rate file", async () => {
  const result = await extractMedia(
    { source: paths.vfr, startSeconds: 0.25, durationSeconds: 2, fps: 2 },
    { tempDirectory: tempRoot },
  );
  expect(result.frames).toHaveLength(4);
  expect(result.frames.map((frame) => frame.sampleTimeSeconds)).toEqual([0.25, 0.75, 1.25, 1.75]);
  const pts = result.frames.map((frame) => frame.ptsSeconds);
  expect(pts[0]).toBeCloseTo(0.3, 2);
  expect(pts[1]).toBeCloseTo(0.8, 2);
  expect(pts[2]).toBeCloseTo(1.3, 2);
  expect(pts[3]).toBeCloseTo(1.9, 2);
  expect(result.frames[0]?.ptsOffsetSeconds).toBeCloseTo(0.05, 2);
  expect(result.coverage.gaps).toEqual([{ media: "audio", reason: "no audio track" }]);
});

test("applies display rotation to extracted frames", async () => {
  const result = await extractMedia(
    { source: paths.rotated, startSeconds: 0, durationSeconds: 1, fps: 1 },
    { tempDirectory: tempRoot },
  );
  expect(result.frames).toHaveLength(1);
  const frame = result.frames[0];
  if (frame === undefined) throw new Error("Expected one frame");
  const image = join(scratchRoot, "rotated-frame.jpg");
  await writeFile(image, frame.bytes);
  const info = (await ffprobeJson([
    "-select_streams",
    "v:0",
    "-show_entries",
    "stream=width,height",
    image,
  ])) as {
    streams: Array<{ width: number; height: number }>;
  };
  expect(info.streams[0]?.width ?? 0).toBeLessThan(info.streams[0]?.height ?? 0);
});

test("pads leading silence and reports a later audio stream start", async () => {
  const result = await extractMedia(
    { source: paths.offset, startSeconds: 0, durationSeconds: 2, fps: 2 },
    { tempDirectory: tempRoot },
  );
  expect(result.frames).toHaveLength(4);
  expect(result.audio).not.toBeNull();
  expect(result.audio?.startSeconds).toBe(0);
  expect(result.audio?.durationSeconds).toBeCloseTo(2, 2);
  expect(result.audio?.audibleStartSeconds ?? 0).toBeGreaterThan(0.8);
  expect(result.audio?.audibleEndSeconds ?? 0).toBeCloseTo(2, 1);
  expect(result.coverage.gaps).toContainEqual({ media: "audio", reason: "stream starts later" });
});

test("reports no audio track for silent video and no video track for audio", async () => {
  const silent = await extractMedia(
    { source: paths.silent, startSeconds: 0, durationSeconds: 1, fps: 1 },
    { tempDirectory: tempRoot },
  );
  expect(silent.frames.length).toBe(1);
  expect(silent.audio).toBeNull();
  expect(silent.coverage.gaps).toContainEqual({ media: "audio", reason: "no audio track" });

  const audio = await extractMedia(
    { source: paths.audio, startSeconds: 0, durationSeconds: 2 },
    { tempDirectory: tempRoot },
  );
  expect(audio.frames).toEqual([]);
  expect(audio.audio).not.toBeNull();
  expect(audio.coverage.gaps).toContainEqual({ media: "frames", reason: "no video track" });
});

test("reports end of file and clips audio when the interval passes the end", async () => {
  const result = await extractMedia(
    { source: paths.av, startSeconds: 3, durationSeconds: 2, fps: 2 },
    { tempDirectory: tempRoot },
  );
  expect(result.frames.length).toBeLessThan(4);
  expect(result.audio?.durationSeconds).toBeCloseTo(1, 2);
  expect(result.coverage.gaps).toContainEqual({ media: "frames", reason: "end of file" });
  expect(result.coverage.gaps).toContainEqual({ media: "audio", reason: "end of file" });
});

test("truncates duration at the budget and marks it in coverage", async () => {
  const result = await extractMedia(
    { source: paths.av, startSeconds: 0, durationSeconds: 4, fps: 2 },
    { tempDirectory: tempRoot, maxDurationSeconds: 2 },
  );
  expect(result.frames).toHaveLength(4);
  expect(result.audio?.durationSeconds).toBeCloseTo(2, 2);
  expect(result.coverage.gaps).toContainEqual({ media: "frames", reason: "budget" });
  expect(result.coverage.gaps).toContainEqual({ media: "audio", reason: "budget" });
});

test("downloads URLs through pi-agent-web acquisition and follows redirects", async () => {
  const redirectBefore = hits.get("/redirect") ?? 0;
  const videoBefore = hits.get("/video") ?? 0;
  const result = await extractMedia(
    { source: `${baseUrl}/redirect`, startSeconds: 0, durationSeconds: 1, fps: 1 },
    { tempDirectory: tempRoot },
  );
  expect(result.frames.length).toBe(1);
  expect(result.audio).not.toBeNull();
  expect(hits.get("/redirect")).toBe(redirectBefore + 1);
  expect(hits.get("/video")).toBe(videoBefore + 1);
});

test("rejects an oversize HTTP body with the download limit", async () => {
  await expect(
    extractMedia(
      { source: `${baseUrl}/over`, startSeconds: 0, durationSeconds: 1, fps: 1 },
      { tempDirectory: tempRoot, maxDownloadBytes: 1024 },
    ),
  ).rejects.toBeInstanceOf(MediaDownloadLimitError);
});

test("does not let a downloaded playlist open another URL", async () => {
  const before = hits.get("/secret.mp4") ?? 0;
  await expect(
    extractMedia(
      { source: `${baseUrl}/playlist.m3u8`, startSeconds: 0, durationSeconds: 1, fps: 1 },
      { tempDirectory: tempRoot },
    ),
  ).rejects.toBeInstanceOf(MediaDecodeError);
  expect(hits.get("/secret.mp4") ?? 0).toBe(before);
});

test("cancellation mid-decode kills the decoder and removes temporary files", async (context) => {
  context.skip(
    process.platform !== "linux",
    "The surviving-process check reads /proc, which exists only on Linux",
  );
  const cancelRoot = await mkdtemp(join(scratchRoot, "cancel-"));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 80);
  try {
    await expect(
      extractMedia(
        { source: paths.slow, startSeconds: 0, durationSeconds: 20, fps: 2 },
        { tempDirectory: cancelRoot, signal: controller.signal },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
  } finally {
    clearTimeout(timer);
  }
  expect(await readdir(cancelRoot)).toEqual([]);
  const found = await processesContaining(paths.slow);
  expect(found).toEqual([]);
});

test("cancellation mid-download stops the request and removes temporary files", async () => {
  const cancelRoot = await mkdtemp(join(scratchRoot, "download-cancel-"));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30);
  try {
    await expect(
      extractMedia(
        { source: `${baseUrl}/slow-stream`, startSeconds: 0, durationSeconds: 1, fps: 1 },
        { tempDirectory: cancelRoot, signal: controller.signal },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
  } finally {
    clearTimeout(timer);
  }
  expect(await readdir(cancelRoot)).toEqual([]);
});

test("decode time budget fails clearly and cleans up", async () => {
  const budgetRoot = await mkdtemp(join(scratchRoot, "decode-budget-"));
  await expect(
    extractMedia(
      { source: paths.slow, startSeconds: 0, durationSeconds: 20, fps: 2 },
      { tempDirectory: budgetRoot, maxDecodeTimeMs: 1 },
    ),
  ).rejects.toBeInstanceOf(MediaDecodeTimeoutError);
  expect(await readdir(budgetRoot)).toEqual([]);
});

test("output size budget fails clearly and cleans up", async () => {
  const budgetRoot = await mkdtemp(join(scratchRoot, "output-budget-"));
  await expect(
    extractMedia(
      { source: paths.av, startSeconds: 0, durationSeconds: 2, fps: 1 },
      { tempDirectory: budgetRoot, maxOutputBytes: 512 },
    ),
  ).rejects.toBeInstanceOf(MediaOutputLimitError);
  expect(await readdir(budgetRoot)).toEqual([]);
});

async function processesContaining(marker: string): Promise<number[]> {
  const entries = await readdir("/proc");
  const found: number[] = [];
  for (const entry of entries) {
    if (!/^\d+$/u.test(entry)) continue;
    try {
      const cmdline = await readFile(`/proc/${entry}/cmdline`, "utf8");
      if (cmdline.split("\0").join(" ").includes(marker)) found.push(Number(entry));
    } catch {
      // Processes can exit while scanning.
    }
  }
  return found;
}
