import { describe, expect, it } from "vitest";

import {
  lookupMediaCapabilities,
  mediaToolSupport,
  type MediaRouteCapabilities,
} from "./src/capabilities.ts";
import { attachMedia } from "./src/payload.ts";
import { MediaStore } from "./src/store.ts";

const ASTRA = { provider: "openai-codex", id: "gpt-6.3-astra", api: "openai-codex-responses" };
const ALL: MediaRouteCapabilities = {
  images: true,
  audio: true,
  mixedToolOutput: true,
  nativeVideo: false,
};

const LIMITS = { requestBytes: 1_000_000, frames: 20 };

describe("media route capabilities", () => {
  it("knows the subscription Astra route", () => {
    expect(lookupMediaCapabilities(ASTRA)).toEqual(ALL);
  });

  it("promises nothing when the provider, model or API differs", () => {
    for (const other of [
      { ...ASTRA, provider: "openai" },
      { ...ASTRA, id: "gpt-6.3" },
      { ...ASTRA, api: "openai-responses" },
    ]) {
      expect(lookupMediaCapabilities(other)).toBeUndefined();
    }
    expect(mediaToolSupport(undefined)).toEqual({ listen: false, watch: false });
  });

  it("offers a tool only where its media fits into a mixed tool result", () => {
    expect(mediaToolSupport({ ...ALL, audio: false })).toEqual({ listen: false, watch: true });
    expect(mediaToolSupport({ ...ALL, images: false })).toEqual({ listen: true, watch: false });
    expect(mediaToolSupport({ ...ALL, mixedToolOutput: false })).toEqual({
      listen: false,
      watch: false,
    });
  });

  it("sends nothing of a modality the route cannot take", () => {
    const store = new MediaStore(1_000_000);
    store.add({
      callId: "call",
      label: null,
      media: {
        frames: [{ seconds: 0, dataUrl: "data:image/jpeg;base64,AA==" }],
        audio: { startSeconds: 0, dataUrl: "data:audio/mpeg;base64,AA==" },
      },
    });
    const payload = { input: [{ type: "function_call_output", call_id: "call", output: "" }] };
    const sent = (capabilities: MediaRouteCapabilities): string =>
      JSON.stringify(
        attachMedia(payload, (id) => store.clipsFor(id), capabilities, LIMITS).payload,
      );

    expect(sent({ ...ALL, audio: false })).not.toContain("data:audio");
    expect(sent({ ...ALL, audio: false })).toContain("data:image");
    expect(sent({ ...ALL, images: false })).not.toContain("data:image");
    expect(sent({ ...ALL, images: false })).toContain("data:audio");
  });

  it("adds media to the output of a grammar tool call and keeps its type and call", () => {
    const store = new MediaStore(1_000_000);
    const frame = "data:image/jpeg;base64,AA==";
    store.add({
      callId: "script",
      label: null,
      media: { frames: [{ seconds: 0, dataUrl: frame }], audio: null },
    });
    const other = { type: "custom_tool_call_output", call_id: "other", output: "other result" };
    const payload = {
      input: [other, { type: "custom_tool_call_output", call_id: "script", output: "receipt" }],
    };

    const attached = attachMedia(payload, (id) => store.clipsFor(id), ALL, LIMITS);

    expect(attached.payload).toMatchObject({
      input: [
        other,
        {
          type: "custom_tool_call_output",
          call_id: "script",
          output: [
            { type: "input_text", text: "receipt" },
            { type: "input_text", text: "Frame at 0s" },
            { type: "input_image", detail: "auto", image_url: frame },
          ],
        },
      ],
    });
  });

  it("counts the images a result already holds against its frame limit", () => {
    const store = new MediaStore(1_000_000);
    const frame = (second: number) => ({ seconds: second, dataUrl: "data:image/jpeg;base64,AA==" });
    store.add({
      callId: "call",
      label: null,
      media: { frames: [0, 1, 2, 3].map(frame), audio: null },
    });
    const native = { type: "input_image", image_url: "data:image/png;base64,AA==" };
    const output = Array.from({ length: LIMITS.frames - 2 }, () => native);
    const payload = { input: [{ type: "function_call_output", call_id: "call", output }] };

    const attached = attachMedia(payload, (id) => store.clipsFor(id), ALL, LIMITS);

    expect(JSON.stringify(attached.payload).match(/"input_image"/g)).toHaveLength(LIMITS.frames);
  });
});
