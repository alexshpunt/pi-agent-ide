import type { MediaExtraction, MediaGap } from "pi-agent-media";

import { IDE_OUTPUT_LIMITS } from "#src/composite/output-limits.ts";

import type { MediaRouteCapabilities } from "./capabilities.ts";
import { seconds } from "./payload.ts";
import type { ClipMedia } from "./store.ts";

export const MEDIA_LIMITS = {
  /** Frames of one tool result, which a script's calls share. */
  frames: IDE_OUTPUT_LIMITS.images,
  /** Longest frame side that keeps that many frames within the shared pixel budget. */
  frameEdge: Math.floor(Math.sqrt(IDE_OUTPUT_LIMITS.pixels / IDE_OUTPUT_LIMITS.images)),
  audioSeconds: 300,
  /** What `watch` samples and covers when a call names no rate or duration. */
  watchFps: 2,
  watchSeconds: 30,
  /** OpenAI documents 50 MB per request; the subscription route documents no limit of its own. */
  requestBytes: 50_000_000,
  /** Room for what joins the request after its size was measured. */
  requestMarginBytes: 256 * 1024,
} as const;

export type MediaTool = "listen" | "watch";

export interface FrameDelivery {
  readonly sent: number;
  readonly requestedFps: number;
  readonly fps: number;
  readonly firstSeconds: number | null;
  readonly lastSeconds: number | null;
  /** Why frames are absent or fewer than the interval asked for. */
  readonly missing: readonly string[];
}

export interface AudioDelivery {
  readonly sentSeconds: number;
  readonly startSeconds: number | null;
  readonly endSeconds: number | null;
  readonly missing: readonly string[];
}

export interface Delivery {
  readonly tool: MediaTool;
  readonly source: string;
  readonly route: string;
  readonly startSeconds: number;
  readonly durationSeconds: number;
  readonly fileSeconds: number | null;
  /** Null for listen. */
  readonly frames: FrameDelivery | null;
  readonly audio: AudioDelivery;
}

export interface Room {
  readonly frames: number;
  readonly bytes: number;
}

/** Fit decoded media into what one request can still carry and describe what was left out. */
export function fitDelivery(input: {
  readonly tool: MediaTool;
  readonly extraction: MediaExtraction;
  readonly route: string;
  readonly capabilities: MediaRouteCapabilities;
  readonly room: Room;
}): { delivery: Delivery; media: ClipMedia | null } {
  const { extraction, room } = input;
  const { coverage } = extraction;
  const { decoded, requested } = coverage;
  const reasons = (media: MediaGap["media"]): string[] =>
    coverage.gaps
      .filter((gap) => gap.media === media)
      .map((gap) => gapReason(gap, decoded.fileSeconds));

  const audioMissing = reasons("audio");
  let audio: ClipMedia["audio"] = null;
  let audioBytes = 0;
  if (!input.capabilities.audio) audioMissing.push("the route cannot receive audio");
  else if (extraction.audio !== null) {
    const dataUrl = toDataUrl(extraction.audio.mediaType, extraction.audio.bytes);
    if (dataUrl.length > room.bytes) audioMissing.push("request size limit");
    else {
      audio = { startSeconds: extraction.audio.startSeconds, dataUrl };
      audioBytes = dataUrl.length;
    }
  }

  const frameMissing = reasons("frames");
  let frames = extraction.frames.map((frame) => ({
    seconds: frame.ptsSeconds,
    dataUrl: toDataUrl(frame.mediaType, frame.bytes),
  }));
  if (frames.length > room.frames) {
    frames = spread(frames, room.frames);
    frameMissing.push(`limit of ${MEDIA_LIMITS.frames} frames per tool result`);
  }
  const frameBytes = frames.reduce((sum, frame) => sum + frame.dataUrl.length, 0);
  const frameRoom = Math.max(0, room.bytes - audioBytes);
  if (frameBytes > frameRoom) {
    frames = spread(frames, Math.floor((frameRoom / frameBytes) * frames.length));
    frameMissing.push("request size limit");
  }

  // Frames dropped here lower the rate of what the model gets.
  const kept = extraction.frames.length === 0 ? 1 : frames.length / extraction.frames.length;
  const delivery: Delivery = {
    tool: input.tool,
    source: requested.source,
    route: input.route,
    startSeconds: requested.startSeconds,
    durationSeconds: requested.durationSeconds,
    fileSeconds: decoded.fileSeconds,
    frames:
      requested.fps === null
        ? null
        : {
            sent: frames.length,
            requestedFps: requested.fps,
            fps: (decoded.fps ?? requested.fps) * kept,
            firstSeconds: frames[0]?.seconds ?? null,
            lastSeconds: frames.at(-1)?.seconds ?? null,
            missing:
              frames.length === 0 && frameMissing.length === 0
                ? ["no frames in the interval"]
                : frameMissing,
          },
    audio: {
      sentSeconds: audio === null ? 0 : (extraction.audio?.durationSeconds ?? 0),
      startSeconds: audio === null ? null : (extraction.audio?.startSeconds ?? null),
      endSeconds: audio === null ? null : (extraction.audio?.endSeconds ?? null),
      missing:
        audio === null && audioMissing.length === 0 ? ["no audio in the interval"] : audioMissing,
    },
  };
  const media = frames.length === 0 && audio === null ? null : { frames, audio };
  return { delivery, media };
}

/** The text the session keeps: what reached the model and what did not. */
export function receipt(delivery: Delivery): string {
  const end = delivery.startSeconds + delivery.durationSeconds;
  const length =
    delivery.fileSeconds === null ? "" : ` (file length ${seconds(delivery.fileSeconds)})`;
  const lines = [
    `${delivery.tool} ${delivery.source}, ${seconds(delivery.startSeconds)}–${seconds(end)}${length}`,
  ];
  const { frames, audio } = delivery;
  if (frames !== null) {
    const why = frames.missing.join(", ");
    if (frames.sent === 0) lines.push(`Frames not delivered: ${why}.`);
    else {
      const rate =
        frames.fps < frames.requestedFps - 1e-6
          ? `${rounded(frames.fps)} per second (lowered from ${rounded(frames.requestedFps)} ` +
            "to fit the limits)"
          : `${rounded(frames.fps)} per second`;
      lines.push(
        `Frames: ${frames.sent} sent, ${rate}, from ${seconds(frames.firstSeconds ?? 0)} ` +
          `to ${seconds(frames.lastSeconds ?? 0)}.${why ? ` Incomplete: ${why}.` : ""}`,
      );
    }
  }
  const why = audio.missing.join(", ");
  if (audio.sentSeconds === 0) lines.push(`Audio not delivered: ${why}.`);
  else
    lines.push(
      `Audio: ${seconds(audio.sentSeconds)} sent, ${seconds(audio.startSeconds ?? 0)}–` +
        `${seconds(audio.endSeconds ?? 0)}.${why ? ` Incomplete: ${why}.` : ""}`,
    );
  if ((frames?.sent ?? 0) > 0 || audio.sentSeconds > 0)
    lines.push(
      `The media is attached to this result for ${delivery.route} and is kept in memory only: ` +
        "after a reload or compaction, call again.",
    );
  return lines.join("\n");
}

function gapReason(gap: MediaGap, fileSeconds: number | null): string {
  if (gap.reason === "end of file" && fileSeconds !== null)
    return `the file ends at ${seconds(fileSeconds)}`;
  if (gap.reason === "end of file") return "the file ends";
  if (gap.reason === "budget") return `limit of ${MEDIA_LIMITS.audioSeconds}s per call`;
  if (gap.reason === "stream starts later") return "the stream starts later";
  if (gap.reason === "too short") return "the interval is too short";
  return gap.reason;
}

/** Keep `count` items spread evenly over the list. */
function spread<T>(items: readonly T[], count: number): T[] {
  if (count >= items.length) return [...items];
  return items.filter(
    (_, index) =>
      Math.floor((index * count) / items.length) !==
      Math.floor(((index - 1) * count) / items.length),
  );
}

function toDataUrl(mediaType: string, bytes: Uint8Array): string {
  return `data:${mediaType};base64,${Buffer.from(bytes).toString("base64")}`;
}

function rounded(value: number): number {
  return Number(value.toFixed(2));
}
