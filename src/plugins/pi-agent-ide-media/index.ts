import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  extractMedia,
  type MediaAudioClip,
  type MediaCoverage,
  type MediaFrame,
  type MediaGap,
} from "pi-agent-media";

import {
  DEFAULT_MEDIA_BUDGETS,
  fitMediaToRequestBudget,
  type BudgetAudio,
  type BudgetFrame,
  type MediaBudgetLimits,
} from "./src/budget.ts";
import {
  lookupMediaCapabilities,
  mediaRouteKey,
  mediaToolSupport,
  type MediaRouteCapabilities,
} from "./src/capabilities.ts";
import { attachMediaToProviderPayload } from "./src/payload.ts";
import { buildMediaReceipt, type MissingToken } from "./src/receipt.ts";
import { MediaStore, providerCallId } from "./src/store.ts";

const LISTEN_TOOL = "listen";
const WATCH_TOOL = "watch";
const MEDIA_NAMESPACE = "ide_media";
const MAX_DECODE_FRAMES = 240;

interface MediaParams {
  source: string;
  start?: number;
  duration?: number;
  fps?: number;
}

interface StoredFrame extends BudgetFrame {
  readonly bytes: number;
}
interface StoredAudio extends BudgetAudio {
  readonly bytes: number;
}

interface ExtractionShape {
  readonly frames: readonly MediaFrame[];
  readonly audio: MediaAudioClip | null;
  readonly coverage: MediaCoverage;
}

type ReceiptDetails = Record<string, unknown>;

export default function registerIdeMedia(pi: ExtensionAPI): void {
  const store = new MediaStore();
  const parents = new Map<string, string>();
  let conflictAtLoad = detectMediaToolConflict(pi);
  let conflictNotified = false;
  let lastExposure = "true|true";
  let shutDown = false;

  const toolDefinition = (tool: "listen" | "watch", exposure: "direct" | "hidden") => {
    const common = {
      source: Type.String({
        minLength: 1,
        description: "Local path or direct HTTP(S) media URL, not a webpage.",
      }),
      start: Type.Optional(
        Type.Number({
          minimum: 0,
          description: "Start on the original file timeline in seconds (default 0).",
        }),
      ),
    };
    if (tool === LISTEN_TOOL) {
      return {
        name: LISTEN_TOOL,
        label: "Listen",
        exposure,
        namespace: {
          name: MEDIA_NAMESPACE,
          description: "Hear native audio from media on routes that support audio in tool results.",
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
        description:
          "Hear native audio from a local audio/video file or direct HTTP(S) media URL. Returns a text receipt stating audio seconds actually delivered and any missing interval or reason. Registered only when the current route supports audio in tool results.",
        promptSnippet: "Listen to an interval of a local or HTTP media file",
        parameters: Type.Object(
          {
            ...common,
            duration: Type.Optional(
              Type.Number({
                minimum: 0.1,
                maximum: DEFAULT_MEDIA_BUDGETS.maxAudioSeconds,
                description: "Seconds to hear (default and maximum 300).",
              }),
            ),
          },
          { additionalProperties: false },
        ),
        execute: (
          id: string,
          parameters: MediaParams,
          signal: AbortSignal | undefined,
          _update: unknown,
          ctx: ExtensionToolContext,
        ) => runMedia("listen", id, parameters, signal, ctx),
      };
    }
    return {
      name: WATCH_TOOL,
      label: "Watch",
      exposure,
      namespace: {
        name: MEDIA_NAMESPACE,
        description: "See timestamped frames and hear audio from media on supported routes.",
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      description:
        "Watch an interval of a local video file or direct HTTP(S) video URL as timestamped frames plus native audio when present. Returns a text receipt stating frames and audio seconds actually delivered and anything dropped or missing. Registered only when the current route supports images in tool results.",
      promptSnippet: "Watch an interval of a local or HTTP video file",
      parameters: Type.Object(
        {
          ...common,
          duration: Type.Optional(
            Type.Number({
              minimum: 0.1,
              maximum: DEFAULT_MEDIA_BUDGETS.maxAudioSeconds,
              description: "Seconds to watch (default 30 or fewer to fit the image budget).",
            }),
          ),
          fps: Type.Optional(
            Type.Number({
              minimum: 0.2,
              maximum: 12,
              description:
                "Frames per second (default 2). Fewer than 20 frames fit the shared image budget.",
            }),
          ),
        },
        { additionalProperties: false },
      ),
      execute: (
        id: string,
        parameters: MediaParams,
        signal: AbortSignal | undefined,
        _update: unknown,
        ctx: ExtensionToolContext,
      ) => runMedia("watch", id, parameters, signal, ctx),
    };
  };

  function applyRoute(model: ExtensionContext["model"] | undefined): void {
    if (!model) return;
    // Inventory and pre-selection runtimes use an unnamed placeholder until a route exists.
    if (model.provider === "unknown" && model.id === "unknown" && model.api === "unknown") return;
    const support = mediaToolSupport(lookupMediaCapabilities(model));
    const next = `${support.listen}|${support.watch}`;
    if (next === lastExposure) return;
    lastExposure = next;
    pi.registerTool(toolDefinition("listen", support.listen ? "direct" : "hidden") as never);
    pi.registerTool(toolDefinition("watch", support.watch ? "direct" : "hidden") as never);
    if (!support.listen || !support.watch) {
      const hiddenNames = new Set([
        ...(support.listen ? [] : [LISTEN_TOOL]),
        ...(support.watch ? [] : [WATCH_TOOL]),
      ]);
      const active = pi.getActiveTools();
      const nextActive = active.filter((name) => !hiddenNames.has(name));
      if (nextActive.length !== active.length) pi.setActiveTools(nextActive);
    }
  }

  function notifyConflict(ctx: ExtensionContext): void {
    if (conflictNotified) return;
    conflictNotified = true;
    const message =
      "Agent IDE media: the media prototype extension (listen.ts) is loaded and conflicts with the built-in listen/watch tools. Remove listen.ts from your Pi extensions and reload Pi so the IDE media tools work with capability routing and budgets.";
    try {
      ctx.ui.notify(message, "warning");
    } catch {
      // Headless modes may have no notification surface; stderr still shows the conflict.
    }
    process.stderr.write(`[pi-agent-ide] ${message}\n`);
  }

  function checkConflict(ctx: ExtensionContext): void {
    if (conflictAtLoad || detectMediaToolConflict(pi)) {
      conflictAtLoad = true;
      notifyConflict(ctx);
    }
  }

  pi.registerTool(toolDefinition("listen", "direct") as never);
  pi.registerTool(toolDefinition("watch", "direct") as never);

  pi.on("session_start", (_event, ctx) => {
    shutDown = false;
    conflictNotified = false;
    store.clear();
    parents.clear();
    applyRoute(ctx.model);
    checkConflict(ctx);
  });

  pi.on("session_shutdown", () => {
    shutDown = true;
    store.clear();
    parents.clear();
  });

  pi.on("session_compact", () => store.clear());
  pi.on("session_tree", () => store.clear());
  pi.on("agent_end", () => store.clear());

  pi.on("model_select", (event) => {
    store.clear();
    applyRoute(event.model);
  });

  pi.on("message_end", (event) => {
    if (event.message.role === "assistant") store.clear();
  });

  pi.on("tool_execution_start", (event) => {
    if (event.parentToolCallId !== undefined) {
      parents.set(event.toolCallId, parents.get(event.parentToolCallId) ?? event.parentToolCallId);
    }
  });
  pi.on("tool_execution_end", (event) => {
    parents.delete(event.toolCallId);
  });

  pi.on("before_agent_start", (_event, ctx) => {
    applyRoute(ctx.model);
    checkConflict(ctx);
  });

  pi.on("before_provider_request", (event, ctx) => {
    if (shutDown || store.size === 0) return;
    const model = ctx.model;
    if (!model) return;
    const result = attachMediaToProviderPayload(event.payload, model, store);
    if (!result.changed) return;
    return result.payload;
  });

  function rootCallId(id: string): string {
    const firstSegment = id.includes("/") ? id.slice(0, id.indexOf("/")) : id;
    const root = parents.get(id) ?? firstSegment;
    return providerCallId(root);
  }

  function estimateAvailableRequestBytes(
    ctx: ExtensionToolContext,
    budgets: MediaBudgetLimits,
  ): number {
    let history = 0;
    try {
      for (const entry of ctx.sessionManager.getBranch())
        history += Buffer.byteLength(JSON.stringify(entry));
      history += Buffer.byteLength(ctx.getSystemPrompt());
    } catch {
      return 0;
    }
    return Math.max(0, budgets.maxRequestBytes - history - budgets.requestOverheadBytes);
  }

  async function runMedia(
    tool: "listen" | "watch",
    id: string,
    params: MediaParams,
    signal: AbortSignal | undefined,
    ctx: ExtensionToolContext,
  ): Promise<{ content: { type: "text"; text: string }[]; details: ReceiptDetails }> {
    const model = ctx.model;
    const capabilities = lookupMediaCapabilities(model);
    const support = mediaToolSupport(capabilities);
    if (!model || !capabilities || !support[tool]) {
      const text = `${tool} is not available on this route: it does not support the media tool result required by this tool.`;
      return { content: [{ type: "text", text }], details: { available: false } };
    }
    const budgets = DEFAULT_MEDIA_BUDGETS;
    const startSeconds = params.start ?? 0;
    const fps = tool === "watch" ? (params.fps ?? 2) : undefined;
    const durationSeconds =
      params.duration ??
      (tool === "listen" ? budgets.maxAudioSeconds : Math.min(30, budgets.maxImages / (fps ?? 2)));
    if (!Number.isFinite(startSeconds) || startSeconds < 0)
      throw new RangeError("start must be a non-negative finite number");
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0)
      throw new RangeError("duration must be a positive finite number");
    if (fps !== undefined && (!Number.isFinite(fps) || fps <= 0))
      throw new RangeError("fps must be a positive finite number");

    const extraction = await extractForTool(tool, {
      source: params.source,
      startSeconds,
      durationSeconds,
      ...(fps === undefined ? {} : { fps }),
      capabilities,
      budgets,
      cwd: ctx.cwd,
      ...(signal === undefined ? {} : { signal }),
    });

    const selectedFrames =
      tool === "watch"
        ? await selectFrames(extraction.frames, budgets)
        : { frames: [] as BudgetFrame[], dropped: 0 };
    const decodedFrames = tool === "watch" ? extraction.frames.length : 0;
    const droppedFramesByImageBudget =
      tool === "watch" ? decodedFrames - selectedFrames.frames.length : 0;
    const audioCaps = capabilities.audio && capabilities.mixedToolOutput;
    let audio: StoredAudio | null = null;
    let droppedAudioByCap = 0;
    let audioUnavailableReason: string | undefined;
    if (!audioCaps) {
      audioUnavailableReason = "route does not support audio in tool results";
    } else if (extraction.audio) {
      if (extraction.audio.bytes.length > budgets.maxAudioBytes) {
        droppedAudioByCap = extraction.audio.durationSeconds;
        audioUnavailableReason = `budget (audio cap ${budgets.maxAudioBytes} bytes)`;
      } else {
        audio = {
          mediaType: extraction.audio.mediaType,
          dataBase64: Buffer.from(extraction.audio.bytes).toString("base64"),
          bytes: extraction.audio.bytes.length,
          startSeconds: extraction.audio.startSeconds,
          endSeconds: extraction.audio.endSeconds,
          durationSeconds: extraction.audio.durationSeconds,
        };
      }
    }

    const availableBytes = estimateAvailableRequestBytes(ctx, budgets);
    const fit = fitMediaToRequestBudget(selectedFrames.frames, audio, availableBytes);
    const keptFrames = fit.frames;
    const keptAudio = fit.audio;
    const droppedFramesByRequest = fit.droppedFrames;
    const droppedAudioByRequest = fit.droppedAudioSeconds;

    const requestedFrames =
      fps === undefined ? 0 : Math.max(0, Math.ceil(durationSeconds * fps - 1e-9));
    const frameMissing: MissingToken[] = [];
    const frameGaps = extraction.coverage.gaps.filter((gap) => gap.media === "frames");
    const expectedDecodedFrames = extraction.coverage.decoded.expectedFrameCount;
    if (tool === "watch") {
      if (requestedFrames > expectedDecodedFrames)
        addMissing(frameMissing, "budget", requestedFrames - expectedDecodedFrames);
      const gapFrames = Math.max(0, expectedDecodedFrames - extraction.coverage.decoded.frameCount);
      for (const gap of frameGaps) {
        if (gap.reason === "end of file")
          addMissing(frameMissing, gap.reason, gapFrames > 0 ? gapFrames : undefined);
        else if (gap.reason === "budget") addMissing(frameMissing, gap.reason);
        else addMissing(frameMissing, gap.reason);
      }
      if (droppedFramesByImageBudget + droppedFramesByRequest > 0)
        addMissing(
          frameMissing,
          "budget (dropped)",
          droppedFramesByImageBudget + droppedFramesByRequest,
        );
    }
    const deliveredFrames = keptFrames.length;
    const frameDropped = decodedFrames - deliveredFrames;
    if (
      tool === "watch" &&
      requestedFrames > deliveredFrames &&
      !frameMissing.some(
        (token) => token.reason === "budget" || token.reason === "budget (dropped)",
      ) &&
      frameDropped > 0
    )
      addMissing(frameMissing, "budget", frameDropped);
    let frameUnavailableReason: string | undefined;
    if (tool === "watch") {
      if (!capabilities.images || !capabilities.mixedToolOutput)
        frameUnavailableReason = "route does not support frames in tool results";
      else if (frameGaps.some((gap) => gap.reason === "no video track"))
        frameUnavailableReason = "no video track";
      else if (deliveredFrames === 0) {
        if (frameDropped > 0 || frameMissing.some((token) => token.reason.startsWith("budget")))
          frameUnavailableReason = `budget (frames dropped: ${Math.max(frameDropped, requestedFrames)})`;
        else frameUnavailableReason = frameGaps[0]?.reason ?? "no frames decoded";
      }
    }

    const audioMissing: MissingToken[] = [];
    const audioGaps = extraction.coverage.gaps.filter((gap) => gap.media === "audio");
    if (audioCaps) {
      for (const gap of audioGaps) {
        if (gap.reason === "no audio track") {
          if (!extraction.audio) addMissing(audioMissing, gap.reason);
        } else if (gap.reason === "end of file") addMissing(audioMissing, gap.reason);
        else if (gap.reason === "stream starts later") addMissing(audioMissing, gap.reason);
        else if (gap.reason === "budget") addMissing(audioMissing, gap.reason);
        else if (gap.reason === "too short") addMissing(audioMissing, gap.reason);
      }
      if (droppedAudioByCap + droppedAudioByRequest > 0)
        addMissing(audioMissing, "budget", undefined, droppedAudioByCap + droppedAudioByRequest);
      if (
        extraction.audio &&
        audioMissing.length === 0 &&
        durationSeconds > extraction.audio.durationSeconds + 1e-6
      )
        addMissing(audioMissing, "end of file");
      if (!audioUnavailableReason && !extraction.audio) {
        const noTrack = audioGaps.find((gap) => gap.reason === "no audio track");
        const tooShort = audioGaps.find((gap) => gap.reason === "too short");
        if (noTrack) audioUnavailableReason = "no audio track";
        else if (droppedAudioByCap > 0 || droppedAudioByRequest > 0)
          audioUnavailableReason = "budget (audio cap)";
        else if (tooShort) audioUnavailableReason = "too short";
        else if (audioGaps.find((gap) => gap.reason === "end of file"))
          audioUnavailableReason = "end of file";
        else if (audioGaps.find((gap) => gap.reason === "stream starts later"))
          audioUnavailableReason = "stream starts later";
        else audioUnavailableReason = "no audio in the requested interval";
      } else if (!audioUnavailableReason && keptAudio === null && audio !== null) {
        // fitMediaToRequestBudget dropped the whole clip for the request cap.
        audioUnavailableReason = "budget (request size)";
        addMissing(audioMissing, "budget", undefined, audio.durationSeconds);
      } else if (!audioUnavailableReason && keptAudio === null && droppedAudioByCap > 0) {
        audioUnavailableReason = "budget (audio cap)";
      }
    } else if (!audioUnavailableReason) {
      audioUnavailableReason = "route does not support audio in tool results";
    }
    const deliveredAudioSeconds = keptAudio?.durationSeconds ?? 0;
    if (keptAudio === null && audio !== null && audioUnavailableReason === undefined)
      audioUnavailableReason = "budget (request size)";

    if (keptFrames.length > 0 || keptAudio) {
      store.add({
        callId: rootCallId(id),
        routeKey: mediaRouteKey(model),
        frames: keptFrames,
        audio: keptAudio,
      });
    }

    const firstFrame = keptFrames[0];
    const lastFrame = keptFrames[keptFrames.length - 1];
    const summary = {
      tool,
      source: params.source,
      startSeconds,
      durationSeconds,
      fps: fps ?? null,
      capabilities,
      frames: {
        requested: requestedFrames,
        decoded: decodedFrames,
        delivered: deliveredFrames,
        firstTimestampSeconds: firstFrame?.timestampSeconds ?? null,
        lastTimestampSeconds: lastFrame?.timestampSeconds ?? null,
        dropped: Math.max(0, frameDropped),
        missing: frameMissing,
        ...(frameUnavailableReason === undefined
          ? {}
          : { unavailableReason: frameUnavailableReason }),
      },
      audio: {
        requestedSeconds: durationSeconds,
        deliveredSeconds: deliveredAudioSeconds,
        startSeconds: keptAudio?.startSeconds ?? extraction.audio?.startSeconds ?? null,
        endSeconds: keptAudio?.endSeconds ?? extraction.audio?.endSeconds ?? null,
        audibleStartSeconds:
          keptAudio === null
            ? (extraction.audio?.audibleStartSeconds ?? null)
            : (extraction.audio?.audibleStartSeconds ?? null),
        audibleEndSeconds:
          keptAudio === null
            ? (extraction.audio?.audibleEndSeconds ?? null)
            : (extraction.audio?.audibleEndSeconds ?? null),
        droppedSeconds: droppedAudioByCap + droppedAudioByRequest,
        missingSeconds:
          deliveredAudioSeconds > 0
            ? Math.max(0, durationSeconds - deliveredAudioSeconds)
            : audioUnavailableReason === undefined
              ? Math.max(0, durationSeconds - deliveredAudioSeconds)
              : 0,
        missing: audioMissing,
        ...(audioUnavailableReason === undefined
          ? {}
          : { unavailableReason: audioUnavailableReason }),
      },
    };
    const receipt = buildMediaReceipt(summary);
    const details: ReceiptDetails = {
      route: {
        provider: model.provider,
        model: model.id,
        api: String(model.api ?? ""),
        capabilities,
      },
      requested: { source: params.source, startSeconds, durationSeconds, fps: fps ?? null },
      delivered: { frames: deliveredFrames, audioSeconds: deliveredAudioSeconds },
      dropped: {
        frames: droppedFramesByImageBudget + droppedFramesByRequest,
        audioSeconds: droppedAudioByCap + droppedAudioByRequest,
      },
      coverage: extraction.coverage,
      truncated: frameMissing.length > 0 || audioMissing.length > 0,
    };
    return { content: [{ type: "text", text: receipt }], details };
  }

  async function extractForTool(
    tool: "listen" | "watch",
    input: {
      readonly source: string;
      readonly startSeconds: number;
      readonly durationSeconds: number;
      readonly fps?: number;
      readonly capabilities: MediaRouteCapabilities;
      readonly budgets: MediaBudgetLimits;
      readonly cwd: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<ExtractionShape> {
    const options = {
      cwd: input.cwd,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      maxDurationSeconds: input.budgets.maxAudioSeconds,
    };
    if (tool === "listen" || input.fps === undefined) {
      const extraction = await extractMedia(
        {
          source: input.source,
          startSeconds: input.startSeconds,
          durationSeconds: input.durationSeconds,
        },
        options,
      );
      return extraction;
    }
    const expectedFrames = input.durationSeconds * input.fps;
    const audioCaps = input.capabilities.audio && input.capabilities.mixedToolOutput;
    if (expectedFrames <= MAX_DECODE_FRAMES) {
      const extraction = await extractMedia(
        {
          source: input.source,
          startSeconds: input.startSeconds,
          durationSeconds: input.durationSeconds,
          fps: input.fps,
        },
        options,
      );
      return {
        frames: extraction.frames,
        audio: audioCaps ? extraction.audio : null,
        coverage: extraction.coverage,
      };
    }
    const frameDuration = Math.min(input.durationSeconds, input.budgets.maxImages / input.fps);
    const framesExtraction = await extractMedia(
      {
        source: input.source,
        startSeconds: input.startSeconds,
        durationSeconds: frameDuration,
        fps: input.fps,
      },
      options,
    );
    let audioExtraction: Awaited<ReturnType<typeof extractMedia>> | null = null;
    if (audioCaps) {
      audioExtraction = await extractMedia(
        {
          source: input.source,
          startSeconds: input.startSeconds,
          durationSeconds: input.durationSeconds,
        },
        options,
      );
    }
    const gaps: MediaGap[] = [
      ...framesExtraction.coverage.gaps.filter((gap) => gap.media === "frames"),
      ...(audioExtraction?.coverage.gaps.filter((gap) => gap.media === "audio") ?? []),
    ];
    const audio = audioExtraction?.audio ?? null;
    const coverage: MediaCoverage = {
      requested: {
        source: input.source,
        startSeconds: input.startSeconds,
        durationSeconds: input.durationSeconds,
        fps: input.fps,
      },
      decoded: {
        startSeconds: framesExtraction.coverage.decoded.startSeconds,
        endSeconds: Math.max(
          framesExtraction.coverage.decoded.endSeconds ?? input.startSeconds,
          audioExtraction?.coverage.decoded.endSeconds ?? input.startSeconds,
        ),
        frameCount: framesExtraction.coverage.decoded.frameCount,
        expectedFrameCount: Math.max(
          input.durationSeconds * input.fps > input.budgets.maxAudioSeconds * input.fps
            ? Math.ceil(input.budgets.maxAudioSeconds * input.fps - 1e-9)
            : 0,
          framesExtraction.coverage.decoded.expectedFrameCount,
        ),
        audioSeconds: audioExtraction?.coverage.decoded.audioSeconds ?? 0,
        audioStartSeconds: audioExtraction?.coverage.decoded.audioStartSeconds ?? null,
        audioEndSeconds: audioExtraction?.coverage.decoded.audioEndSeconds ?? null,
      },
      gaps,
    };
    return { frames: framesExtraction.frames, audio, coverage };
  }

  async function selectFrames(
    frames: readonly MediaFrame[],
    budgets: MediaBudgetLimits,
  ): Promise<{ frames: StoredFrame[]; dropped: number }> {
    const selected = frames.slice(0, budgets.maxImages);
    const pixelShare = Math.floor(budgets.maxImagePixels / Math.max(1, selected.length));
    const kept: StoredFrame[] = [];
    let bytes = 0;
    for (const frame of selected) {
      let buffer: Buffer = Buffer.from(frame.bytes);
      let mediaType = frame.mediaType;
      try {
        const canvas = await import("@napi-rs/canvas");
        const image = await canvas.loadImage(buffer);
        const scale = Math.min(1, Math.sqrt(pixelShare / (image.width * image.height)));
        if (scale < 1) {
          const width = Math.max(1, Math.floor(image.width * scale));
          const height = Math.max(1, Math.floor(pixelShare / width));
          const canvasImage = canvas.createCanvas(width, height);
          canvasImage.getContext("2d").drawImage(image, 0, 0, width, height);
          buffer = await canvasImage.encode("jpeg", 80);
          mediaType = "image/jpeg";
        }
      } catch {
        continue;
      }
      if (bytes + buffer.byteLength > budgets.maxImageBytes) continue;
      bytes += buffer.byteLength;
      kept.push({
        timestampSeconds: frame.sampleTimeSeconds,
        mediaType,
        dataBase64: buffer.toString("base64"),
        bytes: buffer.byteLength,
      });
    }
    return { frames: kept, dropped: frames.length - kept.length };
  }
}

function addMissing(list: MissingToken[], reason: string, count?: number, seconds?: number): void {
  const normalized = reason === "budget (dropped)" ? "budget" : reason;
  const existing = list.find((token) => token.reason === normalized);
  if (!existing) {
    list.push({
      reason: normalized,
      ...(count === undefined ? {} : { count }),
      ...(seconds === undefined ? {} : { seconds }),
    });
    return;
  }
  if (count !== undefined || existing.count !== undefined)
    (existing as { count?: number }).count = (existing.count ?? 0) + (count ?? 0);
  if (seconds !== undefined || existing.seconds !== undefined)
    (existing as { seconds?: number }).seconds = (existing.seconds ?? 0) + (seconds ?? 0);
}

function detectMediaToolConflict(pi: ExtensionAPI): boolean {
  return pi
    .getAllTools()
    .some(
      (tool) =>
        (tool.name === LISTEN_TOOL || tool.name === WATCH_TOOL) &&
        tool.namespace?.name !== MEDIA_NAMESPACE,
    );
}
