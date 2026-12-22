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
 * The newest media gets the room under `maxBytes` first.
 */
export function attachMedia(
  payload: unknown,
  clipsFor: (callId: string) => readonly Clip[],
  capabilities: MediaRouteCapabilities | undefined,
  maxBytes: number,
): AttachedMedia {
  const unchanged = { payload, changed: false, clips: new Set<Clip>(), baseBytes: 0 };
  // A route without media tools needs no size: serializing a long history is not free.
  if (!capabilities?.mixedToolOutput || !Value.Check(Payload, payload)) return unchanged;

  const baseBytes = Buffer.byteLength(JSON.stringify(payload));

  let room = maxBytes - baseBytes;
  const included = new Set<Clip>();
  const input = [...payload.input];
  let changed = false;
  for (let index = input.length - 1; index >= 0; index--) {
    const item = input[index];
    if (!Value.Check(ToolOutput, item)) continue;
    const blocks: MediaBlock[][] = [];
    for (const clip of [...clipsFor(item.call_id)].reverse()) {
      let added = clipBlocks(clip, capabilities);
      if (clip.media !== null) {
        const size = Buffer.byteLength(JSON.stringify(added));
        if (size <= room) {
          room -= size;
          included.add(clip);
        } else added = [{ type: "input_text", text: OVER_REQUEST_LIMIT }];
      }
      blocks.unshift(added);
    }
    if (blocks.length === 0) continue;
    const output =
      typeof item.output === "string" ? [{ type: "input_text", text: item.output }] : item.output;
    input[index] = { ...item, output: [...output, ...blocks.flat()] };
    changed = true;
  }
  if (!changed) return { ...unchanged, baseBytes };
  return { payload: { ...payload, input }, changed, clips: included, baseBytes };
}

function clipBlocks(clip: Clip, capabilities: MediaRouteCapabilities): MediaBlock[] {
  if (clip.media === null) return [{ type: "input_text", text: clip.droppedNote ?? "" }];
  const blocks: MediaBlock[] = [];
  if (clip.label !== null) blocks.push({ type: "input_text", text: clip.label });
  if (capabilities.images)
    for (const frame of clip.media.frames)
      blocks.push(
        { type: "input_text", text: `Frame at ${seconds(frame.seconds)}` },
        { type: "input_image", detail: "auto", image_url: frame.dataUrl },
      );
  const audio = clip.media.audio;
  if (capabilities.audio && audio !== null)
    blocks.push(
      { type: "input_text", text: `Soundtrack starting at ${seconds(audio.startSeconds)}` },
      { type: "input_audio", audio_url: audio.dataUrl },
    );
  return blocks;
}

export function seconds(value: number): string {
  return `${Number(value.toFixed(3))}s`;
}
