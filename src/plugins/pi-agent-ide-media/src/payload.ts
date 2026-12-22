import {
  DEFAULT_MEDIA_BUDGETS,
  buildMediaBlocks,
  fitMediaToRequestBudget,
  type MediaBlock,
  type MediaBudgetLimits,
} from "./budget.ts";
import { lookupMediaCapabilities, mediaRouteKey, type MediaRouteEntry } from "./capabilities.ts";
import type { MediaStore } from "./store.ts";

type PayloadPart = MediaBlock;
interface PayloadItem {
  type?: string;
  call_id?: string;
  output?: unknown;
  [key: string]: unknown;
}
interface PayloadBody {
  model?: string;
  input?: unknown;
  [key: string]: unknown;
}
interface ModelLike {
  readonly id: string;
  readonly provider: string;
  readonly api: string;
}

export interface MediaAdapterOptions {
  readonly budgets?: MediaBudgetLimits;
  readonly entries?: readonly MediaRouteEntry[];
  readonly currentRouteKey?: string;
}

export interface MediaAdapterResult {
  readonly payload: unknown;
  readonly changed: boolean;
}

/**
 * Attach pending frames and audio from memory to matching function_call_output items.
 * Only media of the current route's capabilities is serialized; unknown routes send nothing.
 */
export function attachMediaToProviderPayload(
  payload: unknown,
  model: ModelLike | undefined,
  store: MediaStore,
  options: MediaAdapterOptions = {},
): MediaAdapterResult {
  if (store.size === 0 || !payload || typeof payload !== "object") {
    return { payload, changed: false };
  }
  const budgets = options.budgets ?? DEFAULT_MEDIA_BUDGETS;
  const capabilities = lookupMediaCapabilities(model, options.entries);
  const routeKey = model ? mediaRouteKey(model) : undefined;
  if (!capabilities || !routeKey) return { payload, changed: false };
  if (!capabilities.mixedToolOutput || (!capabilities.images && !capabilities.audio)) {
    return { payload, changed: false };
  }
  const body = payload as PayloadBody;
  if (!Array.isArray(body.input)) return { payload, changed: false };
  const rawInput = body.input as unknown[];
  const baseBytes = Buffer.byteLength(JSON.stringify(body));
  let remaining = Math.max(0, budgets.maxRequestBytes - baseBytes);
  const input = rawInput.map((rawItem): unknown => {
    if (!rawItem || typeof rawItem !== "object") return rawItem;
    const item = rawItem as PayloadItem;
    if (
      (item.type !== "function_call_output" && item.type !== "custom_tool_call_output") ||
      typeof item.call_id !== "string"
    )
      return rawItem;
    const clips = store.get(item.call_id);
    if (!clips?.length) return rawItem;
    const baseOutput = normalizeOutput(item.output);
    const added: PayloadPart[] = [];
    let requestNotice: string | undefined;
    for (const clip of clips) {
      if (
        options.currentRouteKey !== undefined
          ? clip.routeKey !== options.currentRouteKey
          : clip.routeKey !== routeKey
      )
        continue;
      const allowedFrames = capabilities.images ? clip.frames : [];
      const allowedAudio = capabilities.audio ? clip.audio : null;
      const fit = fitMediaToRequestBudget(allowedFrames, allowedAudio, remaining);
      if (fit.droppedFrames > 0 || fit.droppedAudioSeconds > 0) {
        const reasons: string[] = [];
        if (fit.droppedFrames > 0)
          reasons.push(`${fit.droppedFrames} frames dropped: budget (request size)`);
        if (fit.droppedAudioSeconds > 0)
          reasons.push(`${fit.droppedAudioSeconds}s audio dropped: budget (request size)`);
        requestNotice = `Media request budget: ${reasons.join("; ")}`;
      }
      const blocks: PayloadPart[] = buildMediaBlocks(fit.frames, fit.audio);
      if (blocks.length > 0) {
        const bytes = Buffer.byteLength(JSON.stringify(blocks));
        if (bytes <= remaining) {
          added.push(...blocks);
          remaining -= bytes;
        }
      }
    }
    if (added.length === 0 && !requestNotice) return rawItem;
    const output = [...baseOutput, ...added];
    if (requestNotice !== undefined) output.push({ type: "input_text", text: requestNotice });
    return { ...item, output };
  });
  if (input.every((item, index) => item === rawInput[index])) return { payload, changed: false };
  return { payload: { ...body, input }, changed: true };
}

function normalizeOutput(output: unknown): PayloadPart[] {
  if (typeof output === "string") return [{ type: "input_text", text: output }];
  if (Array.isArray(output)) {
    return output.filter(
      (part): part is PayloadPart => typeof part === "object" && part !== null && "type" in part,
    );
  }
  return [];
}
