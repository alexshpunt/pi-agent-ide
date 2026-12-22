import path from "node:path";
import { expect, test } from "vitest";
import { requiredValue } from "pi-agent-invariant";
import { withTempWorkspace } from "#integration/support/pi-runtime/fixtures.ts";
import {
  deliveryOf,
  ffmpeg,
  makeVideo,
  mediaParts,
  outputParts,
  startFakeCodex,
  startPi,
  writeAgentDir,
} from "#integration/support/media-route.ts";

const imagePixels = (dataUrl: string): number => {
  const jpeg = Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
  for (let at = 2; at < jpeg.length - 9; at += 2 + jpeg.readUInt16BE(at + 2))
    if (jpeg[at + 1] === 0xc0) return jpeg.readUInt16BE(at + 5) * jpeg.readUInt16BE(at + 7);
  throw new Error("Not a baseline JPEG");
};

test("media over the frame, pixel, audio and request limits is cut before sending and reported", async () => {
  await withTempWorkspace(async (cwd) => {
    const agentDir = path.join(cwd, "agent");
    const sessionDir = path.join(cwd, "sessions");
    await makeVideo(path.join(cwd, "clip.mp4"), 12);
    await ffmpeg(["-f", "lavfi", "-i", "sine=duration=310", path.join(cwd, "long.mp3")]);
    const fake = await startFakeCodex();
    await writeAgentDir(agentDir, fake.url);
    const pi = await startPi({ cwd, agentDir, sessionDir });
    try {
      fake.replies.push({
        calls: [
          {
            id: "call_frames",
            name: "watch",
            arguments: { source: "clip.mp4", duration: 12, fps: 4 },
          },
          { id: "call_audio", name: "listen", arguments: { source: "long.mp3", duration: 400 } },
        ],
      });
      await pi.prompt("Watch and listen.");
      const sent = requiredValue(fake.requests[1]);
      const frames = mediaParts(outputParts(sent, "call_frames")).frames;
      expect(frames).toHaveLength(20);
      const pixels = frames.reduce((sum, frame) => sum + imagePixels(frame.image_url ?? ""), 0);
      expect(pixels).toBeLessThanOrEqual(4_000_000);
      const watched = await deliveryOf(sessionDir, "call_frames");
      expect(watched.frames?.fps).toBeCloseTo(20 / 12, 5);
      expect(watched.frames?.requestedFps).toBe(4);
      // The whole interval stays covered.
      expect(watched.frames?.lastSeconds).toBeGreaterThan(11);
      const heard = await deliveryOf(sessionDir, "call_audio");
      expect(heard.audio.sentSeconds).toBe(300);
      expect(heard.audio.missing).not.toEqual([]);

      // Two calls of one script share the limits of the one result the model receives.
      fake.replies.push({
        calls: [
          {
            id: "call_script",
            name: "codemode",
            arguments: {
              code: 'await tools.watch({ source: "clip.mp4" }); await tools.watch({ source: "clip.mp4" });',
            },
          },
        ],
      });
      await pi.prompt("Twice from a script.");
      expect(
        mediaParts(outputParts(requiredValue(fake.requests.at(-1)), "call_script")).frames,
      ).toHaveLength(20);

      // History close to the request limit leaves room for only part of the new media.
      await pi.prompt("x".repeat(49_700_000));
      fake.replies.push({
        calls: [{ id: "call_full", name: "watch", arguments: { source: "clip.mp4" } }],
      });
      await pi.prompt("Watch once more.");
      const full = requiredValue(fake.requests.at(-1));
      expect(Buffer.byteLength(full.raw)).toBeLessThanOrEqual(50_000_000);
      const cut = await deliveryOf(sessionDir, "call_full");
      expect(cut.frames?.sent).toBeLessThan(20);
      expect(cut.frames?.missing).not.toEqual([]);
      expect(mediaParts(outputParts(full, "call_full")).frames).toHaveLength(
        cut.frames?.sent ?? -1,
      );
    } finally {
      await pi.stop();
      fake.server.close();
    }
  });
}, 300_000);
