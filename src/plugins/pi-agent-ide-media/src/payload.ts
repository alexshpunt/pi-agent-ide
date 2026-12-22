import { Type } from "typebox";
import { Value } from "typebox/value";

import type { MediaRouteCapabilities } from "./capabilities.ts";
import type { Clip } from "./store.ts";

export type MediaBlock =
  | { readonly type: "input_text"; readonly text: string }
  | { readonly type: "input_image"; readonly detail: "auto"; readonly image_url: string }
  | { readonly type: "input_audio"; readonly audio_url: string };

const Payload = Type.Object({ input: Type.Array(Type.Unknown()) });
const ToolOutput = Type.Object({
  type: Type.Union([Type.Literal("function_call_output"), Type.Literal("custom_tool_call_output")]),
  call_id: Type.String(),
  output: Type.Union([Type.String(), Type.Array(Type.Unknown())]),
});

const OVER_REQUEST_LIMIT = "Media from this call is not attached: the request size limit is full.";

const ImagePart = Type.Object({ type: Type.Literal("input_image") });

export interface AttachLimits {
  /** Size of the whole serialized request. */
  readonly requestBytes: number;
  /** Images of one tool result, counting those it already holds. */
  readonly frames: number;
}

export interface AttachedMedia {
  /** The payload to send; the original one when no tool result has media. */
  readonly payload: unknown;
  readonly changed: boolean;
  /** Clips whose media the payload now carries. */
  readonly clips: ReadonlySet<Clip>;
  /** Serialized size of the request without the media. */
  readonly baseBytes: number;
}

/**
 * Add stored media to the output of the tool call that produced it, in an OpenAI Responses payload.
 * Pi has no content type for audio or for text interleaved with images in a tool result.
 * The newest media gets the room in the request first.
 */
export function attachMedia(
  payload: unknown,
  clipsFor: (callId: string) => readonly Clip[],
  capabilities: MediaRouteCapabilities | undefined,
  limits: AttachLimits,
): AttachedMedia {
  const unchanged = { payload, changed: false, clips: new Set<Clip>(), baseBytes: 0 };
  // A route without media tools needs no size: serializing a long history is not free.
  if (!capabilities?.mixedToolOutput || !Value.Check(Payload, payload)) return unchanged;

  const baseBytes = Buffer.byteLength(JSON.stringify(payload));

  let room = limits.requestBytes - baseBytes;
  const included = new Set<Clip>();
  const input = [...payload.input];
  let changed = false;
  for (let index = input.length - 1; index >= 0; index--) {
    const item = input[index];
    if (!Value.Check(ToolOutput, item)) continue;
    const clips = clipsFor(item.call_id);
    if (clips.length === 0) continue;

    const output =
      typeof item.output === "string" ? [{ type: "input_text", text: item.output }] : item.output;
    // A script result can already hold images, such as those of its Read calls.
    let frameRoom = limits.frames - output.filter((part) => Value.Check(ImagePart, part)).length;
    const blocks: MediaBlock[][] = [];
    for (const clip of [...clips].reverse()) {
      let added = clipBlocks(clip, capabilities, frameRoom);
      if (clip.media !== null) {
        const size = Buffer.byteLength(JSON.stringify(added));
        if (size <= room) {
          room -= size;
          frameRoom -= added.filter((block) => block.type === "input_image").length;
          included.add(clip);
        } else added = [{ type: "input_text", text: OVER_REQUEST_LIMIT }];
      }
      blocks.unshift(added);
    }
    input[index] = { ...item, output: [...output, ...blocks.flat()] };
    changed = true;
  }
  if (!changed) return { ...unchanged, baseBytes };
  return { payload: { ...payload, input }, changed, clips: included, baseBytes };
}

function clipBlocks(
  clip: Clip,
  capabilities: MediaRouteCapabilities,
  frameRoom: number,
): MediaBlock[] {
  if (clip.media === null) return [{ type: "input_text", text: clip.droppedNote ?? "" }];
  const blocks: MediaBlock[] = [];
  if (clip.label !== null) blocks.push({ type: "input_text", text: clip.label });
  if (capabilities.images) {
    const frames = spread(clip.media.frames, Math.max(0, frameRoom));
    for (const frame of frames)
      blocks.push(
        { type: "input_text", text: `Frame at ${seconds(frame.seconds)}` },
        { type: "input_image", detail: "auto", image_url: frame.dataUrl },
      );
    const omitted = clip.media.frames.length - frames.length;
    if (omitted > 0)
      blocks.push({
        type: "input_text",
        text: `${omitted} frames of this call are not attached: the result is at its image limit.`,
      });
  }
  const audio = clip.media.audio;
  if (capabilities.audio && audio !== null)
    blocks.push(
      { type: "input_text", text: `Soundtrack starting at ${seconds(audio.startSeconds)}` },
      { type: "input_audio", audio_url: audio.dataUrl },
    );
  return blocks;
}

/** Keep `count` items spread evenly over the list. */
export function spread<T>(items: readonly T[], count: number): T[] {
  if (count >= items.length) return [...items];
  return items.filter(
    (_, index) =>
      Math.floor((index * count) / items.length) !==
      Math.floor(((index - 1) * count) / items.length),
  );
}

export function seconds(value: number): string {
  return `${Number(value.toFixed(3))}s`;
}
