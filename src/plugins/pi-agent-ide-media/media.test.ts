import { describe, expect, it } from "vitest";

import { buildMediaBlocks, fitMediaToRequestBudget, mediaBlocksBytes } from "./src/budget.ts";
import {
  MEDIA_ROUTE_ENTRIES,
  lookupMediaCapabilities,
  mediaRouteKey,
  mediaToolSupport,
  type MediaRouteEntry,
} from "./src/capabilities.ts";
import { attachMediaToProviderPayload } from "./src/payload.ts";
import { buildMediaReceipt, type ReceiptSummary } from "./src/receipt.ts";
import { MediaStore } from "./src/store.ts";

const model = {
  id: "gpt-6.3-astra",
  provider: "openai-codex",
  api: "openai-codex-responses",
};
const astra = lookupMediaCapabilities(model) ?? {
  images: true,
  audio: true,
  mixedToolOutput: true,
  nativeVideo: false,
};
const frame = {
  timestampSeconds: 1.5,
  mediaType: "image/jpeg",
  dataBase64: "RlJBTUUx",
  bytes: 6,
};
const audio = {
  mediaType: "audio/mpeg",
  dataBase64: "QVVESU8x",
  bytes: 6,
  startSeconds: 1.5,
  endSeconds: 2.5,
  durationSeconds: 1,
};

describe("media route capability table", () => {
  it("has Astra as one explicit route entry and promises nothing for unknown routes", () => {
    expect(MEDIA_ROUTE_ENTRIES.some((entry) => entry.model === "gpt-6.3-astra")).toBe(true);
    expect(astra).toEqual({ images: true, audio: true, mixedToolOutput: true, nativeVideo: false });
    expect(lookupMediaCapabilities({ ...model, id: "other-model" })).toBeUndefined();
    expect(lookupMediaCapabilities({ ...model, provider: "openai" })).toBeUndefined();
    expect(lookupMediaCapabilities({ ...model, api: "openai-responses" })).toBeUndefined();
    expect(mediaToolSupport(undefined)).toEqual({ listen: false, watch: false });
    expect(mediaRouteKey(model)).toBe("openai-codex|gpt-6.3-astra|openai-codex-responses");
  });

  it("exposes each tool only for its supported modality and mixed output", () => {
    expect(
      mediaToolSupport({ images: true, audio: false, mixedToolOutput: true, nativeVideo: false }),
    ).toEqual({
      listen: false,
      watch: true,
    });
    expect(
      mediaToolSupport({ images: false, audio: true, mixedToolOutput: true, nativeVideo: false }),
    ).toEqual({
      listen: true,
      watch: false,
    });
    expect(
      mediaToolSupport({ images: true, audio: true, mixedToolOutput: false, nativeVideo: false }),
    ).toEqual({
      listen: false,
      watch: false,
    });
  });
});

describe("media provider payload adapter", () => {
  it("attaches timestamps, frames and real audio to the exact call output without mixing neighbours", () => {
    const store = new MediaStore();
    store.add({ callId: "call-a", routeKey: mediaRouteKey(model), frames: [frame], audio });
    store.add({
      callId: "call-b",
      routeKey: mediaRouteKey(model),
      frames: [{ ...frame, timestampSeconds: 9, dataBase64: "RlJBTUUy" }],
      audio: null,
    });
    const payload = {
      model: model.id,
      input: [
        { type: "function_call_output", call_id: "call-a", output: "audio receipt" },
        { type: "function_call_output", call_id: "call-a-extra", output: "untouched" },
        { type: "function_call_output", call_id: "call-b", output: "other receipt" },
        { type: "message", role: "user", content: "last turn" },
      ],
    };
    const result = attachMediaToProviderPayload(payload, model, store);
    expect(result.changed).toBe(true);
    const input = (result.payload as { input: { call_id?: string; output: unknown }[] }).input;
    expect(input[1]?.output).toBe("untouched");
    const a = input[0]?.output as { type: string; [key: string]: unknown }[];
    expect(a[0]).toEqual({ type: "input_text", text: "audio receipt" });
    expect(a).toContainEqual({ type: "input_text", text: "Frame at 1.500s" });
    expect(a).toContainEqual({
      type: "input_image",
      detail: "auto",
      image_url: "data:image/jpeg;base64,RlJBTUUx",
    });
    expect(a).toContainEqual({ type: "input_text", text: "Soundtrack starting at 1.500s" });
    expect(a).toContainEqual({
      type: "input_audio",
      audio_url: "data:audio/mpeg;base64,QVVESU8x",
    });
    const b = input[2]?.output as { type: string; image_url?: string }[];
    expect(JSON.stringify(b)).toContain("Frame at 9.000s");
    expect(JSON.stringify(b)).not.toContain("QVVESU8x");
    expect(JSON.stringify(b)).not.toContain("RlJBTUUx");
  });

  it("sends nothing of a modality that the route capability turns off", () => {
    const store = new MediaStore();
    store.add({ callId: "call-a", routeKey: mediaRouteKey(model), frames: [frame], audio });
    const payload = {
      model: model.id,
      input: [{ type: "function_call_output", call_id: "call-a", output: "receipt" }],
    };
    const imagesOnly: MediaRouteEntry[] = [
      {
        provider: model.provider,
        model: model.id,
        api: model.api,
        capabilities: { images: true, audio: false, mixedToolOutput: true, nativeVideo: false },
      },
    ];
    const imageResult = attachMediaToProviderPayload(payload, model, store, {
      entries: imagesOnly,
    });
    const imageJson = JSON.stringify(imageResult.payload);
    expect(imageJson).toContain("input_image");
    expect(imageJson).not.toContain("input_audio");
    expect(imageJson).not.toContain("QVVESU8x");

    const audioOnly: MediaRouteEntry[] = [
      {
        provider: model.provider,
        model: model.id,
        api: model.api,
        capabilities: { images: false, audio: true, mixedToolOutput: true, nativeVideo: false },
      },
    ];
    const audioResult = attachMediaToProviderPayload(payload, model, store, { entries: audioOnly });
    const audioJson = JSON.stringify(audioResult.payload);
    expect(audioJson).toContain("input_audio");
    expect(audioJson).not.toContain("input_image");
    expect(audioJson).not.toContain("RlJBTUUx");
    expect(attachMediaToProviderPayload(payload, { ...model, id: "unknown" }, store).changed).toBe(
      false,
    );
  });

  it("drops media that does not fit the whole request budget and reports it in the payload", () => {
    const store = new MediaStore();
    store.add({ callId: "call-a", routeKey: mediaRouteKey(model), frames: [frame], audio });
    const payload = {
      model: model.id,
      input: [{ type: "function_call_output", call_id: "call-a", output: "receipt" }],
    };
    const tiny = {
      maxImages: 20,
      maxImagePixels: 4_000_000,
      maxImageBytes: 20 * 1024 * 1024,
      maxAudioSeconds: 300,
      maxAudioBytes: 5 * 1024 * 1024,
      maxRequestBytes: Math.max(1, JSON.stringify(payload).length + 1),
      requestOverheadBytes: 0,
    };
    const result = attachMediaToProviderPayload(payload, model, store, { budgets: tiny });
    const typed = result.payload as {
      input: { output: { type: string; text?: string; image_url?: string }[] }[];
    };
    const output = typed.input[0]?.output ?? [];
    expect(JSON.stringify(output)).not.toContain("RlJBTUUx");
    expect(JSON.stringify(output)).not.toContain("QVVESU8x");
    expect(JSON.stringify(output)).toContain("request size");
  });
});

describe("media budgets and receipts", () => {
  it("fits media before serialization and keeps timestamps and audio blocks stable", () => {
    expect(mediaBlocksBytes([frame], audio)).toBeGreaterThan(0);
    const blocks = buildMediaBlocks([frame], audio);
    expect(blocks.map((block) => block.type)).toEqual([
      "input_text",
      "input_image",
      "input_text",
      "input_audio",
    ]);
    const fit = fitMediaToRequestBudget([frame, frame, frame], audio, 200);
    expect(fit.frames.length).toBeLessThan(3);
    expect(fit.droppedFrames).toBe(3 - fit.frames.length);
  });

  it("states delivered counts and plain not-delivered reasons in the receipt", () => {
    const base: ReceiptSummary = {
      tool: "watch",
      source: "clip.mp4",
      startSeconds: 0,
      durationSeconds: 4,
      fps: 2,
      capabilities: astra,
      frames: {
        requested: 8,
        decoded: 8,
        delivered: 20,
        firstTimestampSeconds: 0,
        lastTimestampSeconds: 3.5,
        dropped: 0,
        missing: [],
      },
      audio: {
        requestedSeconds: 4,
        deliveredSeconds: 4,
        startSeconds: 0,
        endSeconds: 4,
        audibleStartSeconds: 0,
        audibleEndSeconds: 4,
        droppedSeconds: 0,
        missingSeconds: 0,
        missing: [],
      },
    };
    expect(buildMediaReceipt(base)).toContain("frames: delivered 20");
    expect(buildMediaReceipt(base)).toContain("audio: delivered 4.000s");
    const silent = buildMediaReceipt({
      ...base,
      audio: {
        ...base.audio,
        deliveredSeconds: 0,
        audibleStartSeconds: null,
        audibleEndSeconds: null,
        missing: [{ reason: "no audio track" }],
        unavailableReason: "no audio track",
      },
    });
    expect(silent).toContain("audio not delivered: no audio track");
    const noVideo = buildMediaReceipt({
      ...base,
      frames: {
        ...base.frames,
        delivered: 0,
        firstTimestampSeconds: null,
        lastTimestampSeconds: null,
        missing: [{ reason: "no video track" }],
        unavailableReason: "no video track",
      },
    });
    expect(noVideo).toContain("frames not delivered: no video track");
    const audioOnly = buildMediaReceipt({ ...base, tool: "listen" });
    expect(audioOnly).toContain("frames not delivered: listen returns audio only");
  });
});
