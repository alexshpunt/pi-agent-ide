import path from "node:path";
import { expect, test } from "vitest";
import { requiredValue } from "pi-agent-invariant";
import { extractMedia } from "pi-agent-media";
import { withTempWorkspace } from "#integration/support/pi-runtime/fixtures.ts";
import {
  carriesMedia,
  makeVideo,
  mediaParts,
  outputParts,
  sessionText,
  startFakeCodex,
  startPi,
  toolNames,
  writeAgentDir,
  type MediaPart,
} from "#integration/support/media-route.ts";
import { MEDIA_LIMITS } from "#src/plugins/pi-agent-ide-media/src/delivery.ts";

/** The time named in the text part before each frame of one result. */
const frameTimes = (parts: readonly MediaPart[]): number[] =>
  parts.flatMap((part, index) =>
    part.type === "input_image"
      ? [Number(/([\d.]+)s/.exec(parts[index - 1]?.text ?? "")?.[1])]
      : [],
  );

test("watch and listen deliver their own interval with their own result, natively and from Codemode", async () => {
  await withTempWorkspace(async (cwd) => {
    const agentDir = path.join(cwd, "agent");
    const sessionDir = path.join(cwd, "sessions");
    await makeVideo(path.join(cwd, "clip.mp4"), 6);
    const fake = await startFakeCodex();
    await writeAgentDir(agentDir, fake.url);
    const pi = await startPi({ cwd, agentDir, sessionDir });
    try {
      fake.replies.push({
        calls: [
          {
            id: "call_watch",
            name: "watch",
            arguments: { source: "clip.mp4", start: 1, duration: 2 },
          },
          {
            id: "call_listen",
            name: "listen",
            arguments: { source: "clip.mp4", start: 4, duration: 1.5 },
          },
        ],
      });
      await pi.prompt("Watch the start, listen to the end.");
      expect(toolNames(requiredValue(fake.requests[0]))).toEqual(
        expect.arrayContaining(["watch", "listen"]),
      );
      const sent = requiredValue(fake.requests[1]);

      // The audio is the real audio of exactly the requested interval of each call.
      const watched = await extractMedia(
        { source: "clip.mp4", startSeconds: 1, durationSeconds: 2, fps: 2 },
        { cwd, maxFrameEdge: MEDIA_LIMITS.frameEdge },
      );
      const heard = await extractMedia(
        { source: "clip.mp4", startSeconds: 4, durationSeconds: 1.5 },
        { cwd },
      );
      const audioUrl = (bytes: Uint8Array | undefined): string =>
        `data:audio/mpeg;base64,${Buffer.from(requiredValue(bytes)).toString("base64")}`;
      const watch = mediaParts(outputParts(sent, "call_watch"));
      const listen = mediaParts(outputParts(sent, "call_listen"));
      expect(watch.audio.map((part) => part.audio_url)).toEqual([audioUrl(watched.audio?.bytes)]);
      expect(listen.audio.map((part) => part.audio_url)).toEqual([audioUrl(heard.audio?.bytes)]);
      expect(watch.frames.map((part) => part.image_url)).toEqual(
        watched.frames.map(
          (frame) => `data:image/jpeg;base64,${Buffer.from(frame.bytes).toString("base64")}`,
        ),
      );
      expect(listen.frames).toHaveLength(0);
      expect(frameTimes(outputParts(sent, "call_watch"))).toEqual([1, 1.5, 2, 2.5]);

      // A later turn still has the media under the same calls, for follow-up questions.
      await pi.prompt("And what else?");
      const later = requiredValue(fake.requests[2]);
      expect(outputParts(later, "call_watch")).toEqual(outputParts(sent, "call_watch"));
      expect(outputParts(later, "call_listen")).toEqual(outputParts(sent, "call_listen"));

      fake.replies.push({
        calls: [
          {
            id: "call_script",
            name: "codemode",
            arguments: {
              code: [
                'const a = await tools.watch({ source: "clip.mp4", start: 2, duration: 1 });',
                'const b = await tools.listen({ source: "clip.mp4", start: 3, duration: 1 });',
                "text(a); text(b);",
              ].join("\n"),
            },
          },
        ],
      });
      await pi.prompt("Now from a script.");
      const scripted = requiredValue(fake.requests[4]);
      const script = mediaParts(outputParts(scripted, "call_script"));
      expect(script.frames).toHaveLength(2);
      expect(script.audio).toHaveLength(2);
      expect(frameTimes(outputParts(scripted, "call_script"))).toEqual([2, 2.5]);
      // The neighbouring results keep only their own media.
      expect(outputParts(scripted, "call_watch")).toEqual(outputParts(sent, "call_watch"));
    } finally {
      await pi.stop();
      fake.server.close();
    }

    const media = requiredValue(fake.requests[1]).raw.match(/base64,[A-Za-z0-9+/]{120}/g) ?? [];
    expect(media.length).toBeGreaterThan(0);
    const written = `${await sessionText(sessionDir)}\n${await sessionText(agentDir)}\n${pi.output()}`;
    expect(written).toContain("call_script");
    for (const sample of media) expect(written).not.toContain(sample.slice("base64,".length));
    expect(carriesMedia(requiredValue(fake.requests[1]))).toBe(true);
  });
}, 180_000);
