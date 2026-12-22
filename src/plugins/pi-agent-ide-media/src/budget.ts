import { IDE_OUTPUT_LIMITS } from "#src/composite/output-limits.ts";

/** Budgets are applied before serialization. */
export const MEDIA_BUDGET = {
  maxImages: IDE_OUTPUT_LIMITS.images,
  maxImagePixels: IDE_OUTPUT_LIMITS.pixels,
  maxImageBytes: IDE_OUTPUT_LIMITS.imageBytes,
  maxAudioSeconds: 300,
  maxAudioBytes: 5 * 1024 * 1024,
  maxRequestBytes: 8 * 1024 * 1024,
  requestOverheadBytes: 128 * 1024,
} as const;

export interface MediaBudgetLimits {
  readonly maxImages: number;
  readonly maxImagePixels: number;
  readonly maxImageBytes: number;
  readonly maxAudioSeconds: number;
  readonly maxAudioBytes: number;
  readonly maxRequestBytes: number;
  readonly requestOverheadBytes: number;
}

export const DEFAULT_MEDIA_BUDGETS: MediaBudgetLimits = MEDIA_BUDGET;

export interface BudgetFrame {
  readonly timestampSeconds: number;
  readonly mediaType: string;
  readonly dataBase64: string;
}

export interface BudgetAudio {
  readonly mediaType: string;
  readonly dataBase64: string;
  readonly startSeconds: number;
  readonly endSeconds: number;
  readonly durationSeconds: number;
}

export function formatTimestamp(seconds: number): string {
  const safe = Object.is(seconds, -0) ? 0 : seconds;
  return safe.toFixed(3);
}

export type MediaBlock =
  | { type: "input_text"; text: string }
  | { type: "input_image"; detail: "auto"; image_url: string }
  | { type: "input_audio"; audio_url: string };

export function buildMediaBlocks(
  frames: readonly BudgetFrame[],
  audio: BudgetAudio | null,
): MediaBlock[] {
  const blocks: MediaBlock[] = [];
  for (const frame of frames) {
    blocks.push(
      { type: "input_text", text: `Frame at ${formatTimestamp(frame.timestampSeconds)}s` },
      {
        type: "input_image",
        detail: "auto",
        image_url: `data:${frame.mediaType};base64,${frame.dataBase64}`,
      },
    );
  }
  if (audio) {
    blocks.push(
      {
        type: "input_text",
        text: `Soundtrack starting at ${formatTimestamp(audio.startSeconds)}s`,
      },
      {
        type: "input_audio",
        audio_url: `data:${audio.mediaType};base64,${audio.dataBase64}`,
      },
    );
  }
  return blocks;
}

export function mediaBlocksBytes(
  frames: readonly BudgetFrame[],
  audio: BudgetAudio | null,
): number {
  return Buffer.byteLength(JSON.stringify(buildMediaBlocks(frames, audio)));
}

/** Keep a prefix of frames and otherwise whole audio that fits the remaining request budget. */
export function fitMediaToRequestBudget<TFrame extends BudgetFrame, TAudio extends BudgetAudio>(
  frames: readonly TFrame[],
  audio: TAudio | null,
  availableBytes: number,
): {
  readonly frames: TFrame[];
  readonly audio: TAudio | null;
  readonly droppedFrames: number;
  readonly droppedAudioSeconds: number;
} {
  let kept = [...frames];
  let keptAudio = audio;
  let available = Math.max(0, availableBytes);
  while (kept.length > 0 && mediaBlocksBytes(kept, keptAudio) > available) kept.pop();
  if (keptAudio && mediaBlocksBytes(kept, keptAudio) > available) keptAudio = null;
  return {
    frames: kept,
    audio: keptAudio,
    droppedFrames: frames.length - kept.length,
    droppedAudioSeconds: audio && keptAudio === null ? audio.durationSeconds : 0,
  };
}
