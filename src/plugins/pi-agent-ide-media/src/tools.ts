import type { ExtensionAPI, ExtensionToolContext, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import { envelopePattern } from "#src/composite/script-values/result-reference.ts";

import { MEDIA_LIMITS, type MediaTool } from "./delivery.ts";

export const MEDIA_NAMESPACE = "ide_media";

export interface MediaParameters {
  readonly source: string;
  readonly start?: number;
  readonly duration?: number;
  readonly fps?: number;
}

export type RunMedia = (
  tool: MediaTool,
  toolCallId: string,
  parameters: MediaParameters,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) => Promise<{ content: { type: "text"; text: string }[]; details: unknown }>;

const interval = {
  source: Type.String({
    minLength: 1,
    description: "Local path or direct HTTP(S) media URL, not a web page.",
  }),
  start: Type.Optional(Type.Number({ minimum: 0, description: "Start in seconds (default 0)." })),
};
const annotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};
const namespace = {
  name: MEDIA_NAMESPACE,
  description: "Deliver audio and video content to the model.",
};

/** The receipt without the reference envelope, which only the model uses. */
function renderReceipt(
  result: { content: readonly { type: string; text?: string }[] },
  _options: unknown,
  theme: Theme,
): Text {
  const receipt = result.content
    .flatMap((part) => (part.type === "text" ? (part.text ?? "") : []))
    .join("\n")
    .replace(envelopePattern, "");
  return new Text(theme.fg("toolOutput", receipt), 0, 0);
}

/**
 * Register one media tool. `available` is false on a route that cannot take its media from a tool
 * result: the tool is then hidden, and registering it again as available activates it.
 */
export function registerMediaTool(
  pi: ExtensionAPI,
  tool: MediaTool,
  available: boolean,
  run: RunMedia,
): void {
  const exposure = available ? "direct" : "hidden";
  if (tool === "listen") {
    pi.registerTool({
      name: "listen",
      label: "Listen",
      namespace,
      exposure,
      annotations,
      description:
        "Hear the sound of a local audio or video file or a direct HTTP(S) media URL. The audio " +
        "reaches you with this result; the text is a receipt of what was sent. At most " +
        `${MEDIA_LIMITS.audioSeconds} seconds per call.`,
      promptSnippet: "Hear an interval of an audio or video file or media URL",
      parameters: Type.Object(
        {
          ...interval,
          duration: Type.Optional(
            Type.Number({
              exclusiveMinimum: 0,
              description: `Seconds to hear (default ${MEDIA_LIMITS.audioSeconds}).`,
            }),
          ),
        },
        { additionalProperties: false },
      ),
      renderResult: renderReceipt,
      execute: (id, parameters, signal, _update, ctx) => run("listen", id, parameters, signal, ctx),
    });
    return;
  }
  pi.registerTool({
    name: "watch",
    label: "Watch",
    namespace,
    exposure,
    annotations,
    description:
      "See timestamped frames of a local video file or direct HTTP(S) video URL, with its " +
      "soundtrack. Frames and audio reach you with this result; the text is a receipt of what " +
      `was sent. One result holds at most ${MEDIA_LIMITS.frames} frames: a longer interval is ` +
      "sampled at a lower rate, so use a short one to follow fast motion.",
    promptSnippet: "See frames and hear the sound of an interval of a video file or media URL",
    parameters: Type.Object(
      {
        ...interval,
        duration: Type.Optional(
          Type.Number({
            exclusiveMinimum: 0,
            description:
              `Seconds to watch (default ${MEDIA_LIMITS.frames} frames' worth, ` +
              `at most ${MEDIA_LIMITS.watchSeconds}).`,
          }),
        ),
        fps: Type.Optional(
          Type.Number({
            minimum: 0.1,
            maximum: 12,
            description: `Frames per second (default ${MEDIA_LIMITS.watchFps}).`,
          }),
        ),
      },
      { additionalProperties: false },
    ),
    renderResult: renderReceipt,
    execute: (id, parameters, signal, _update, ctx) => run("watch", id, parameters, signal, ctx),
  });
}
