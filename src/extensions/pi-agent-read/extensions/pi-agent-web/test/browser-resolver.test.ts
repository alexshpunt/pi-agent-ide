import { expect, test, vi } from "vitest";
import { UnsupportedContentError, type AgentContent, type ContentHost } from "pi-agent-resource";
import { createWebResolver } from "#src/resolver.ts";

const source = "https://example.test/page";
const rendered: AgentContent = [{ type: "text", text: "Rendered body" }];
const empty: AgentContent = [{ type: "text", text: "" }];

function fixture(
  fetch: typeof globalThis.fetch = vi.fn(async () => new Response("blocked", { status: 403 })),
) {
  const browser = { load: vi.fn(async () => ({ html: "<main>Rendered body</main>", source })) };
  const host = { convert: vi.fn<ContentHost["convert"]>(async () => rendered) };
  return { fetch, browser, host };
}

async function read(f: ReturnType<typeof fixture>, signal?: AbortSignal, timeoutMs = 1000) {
  const resolver = createWebResolver(f.host, { fetch: f.fetch, browser: f.browser, timeoutMs });
  const attempt = await resolver.tryResolve(source, { cwd: "/workspace" });
  if (attempt.kind !== "resolved" || !attempt.resource.read) throw new Error("Not resolved");
  return attempt.resource.read({ signal });
}

const textOf = (content: AgentContent): string =>
  content.map((block) => (block.type === "text" ? block.text : "")).join("\n");

test.each([403, 503])("retries HTTP %s in the browser once", async (status) => {
  const f = fixture(vi.fn(async () => new Response("blocked", { status })));
  await expect(read(f)).resolves.toEqual(rendered);
  expect(f.browser.load).toHaveBeenCalledOnce();
  expect(f.host.convert).toHaveBeenCalledWith(
    expect.objectContaining({ source, mediaType: "text/html; charset=utf-8" }),
    expect.anything(),
  );
});

test("retries network failures", async () => {
  const f = fixture(
    vi.fn(async () => {
      throw new Error("fetch failed");
    }),
  );
  await expect(read(f)).resolves.toEqual(rendered);
  expect(f.browser.load).toHaveBeenCalledOnce();
});

test.each(["empty", "failed"])("retries %s HTML extraction", async (mode) => {
  const f = fixture(
    vi.fn(async () => new Response("<html></html>", { headers: { "content-type": "text/html" } })),
  );
  if (mode === "empty") f.host.convert.mockResolvedValueOnce(empty);
  else f.host.convert.mockRejectedValueOnce(new Error("conversion failed"));
  await expect(read(f)).resolves.toEqual(rendered);
  expect(f.browser.load).toHaveBeenCalledOnce();
});

test.each(["text/html", "text/plain", "application/json"])(
  "keeps successful %s reads on HTTP",
  async (mediaType) => {
    const f = fixture(
      vi.fn(async () => new Response("body", { headers: { "content-type": mediaType } })),
    );
    await expect(read(f)).resolves.toEqual(rendered);
    expect(f.browser.load).not.toHaveBeenCalled();
  },
);

test("preserves empty plain text and non-HTML conversion errors", async () => {
  const f = fixture(
    vi.fn(async () => new Response("", { headers: { "content-type": "text/plain" } })),
  );
  f.host.convert.mockResolvedValueOnce(empty);
  await expect(read(f)).resolves.toEqual(empty);
  f.host.convert.mockRejectedValueOnce(new Error("invalid UTF-8"));
  await expect(read(f)).rejects.toThrow("invalid UTF-8");
  expect(f.browser.load).not.toHaveBeenCalled();
});

test("hands audio and video to the converters and previews what none of them takes", async () => {
  const video = () =>
    new Response("media bytes", { headers: { "content-type": "video/mp4; codecs=avc1" } });
  const f = fixture(vi.fn(async () => video()));

  await expect(read(f)).resolves.toEqual(rendered);
  expect(f.host.convert).toHaveBeenCalledWith(
    expect.objectContaining({ bytes: new TextEncoder().encode("media bytes") }),
    expect.anything(),
  );

  f.host.convert.mockRejectedValueOnce(
    new UnsupportedContentError(source, { provider: "web", capability: "read" }),
  );
  expect(textOf(await read(f))).toContain("video/mp4");
  expect(f.browser.load).not.toHaveBeenCalled();
});

test("previews audio or video too large to convert without downloading it", async () => {
  const oversized = 33 * 1024 * 1024;
  const f = fixture(
    vi.fn(
      async () =>
        new Response("media bytes", {
          headers: { "content-type": "audio/mpeg", "content-length": `${oversized}` },
        }),
    ),
  );

  expect(textOf(await read(f))).toContain(`${oversized}`);
  expect(f.host.convert).not.toHaveBeenCalled();
});

test("returns bounded metadata and preview without downloading an unsupported attachment", async () => {
  let cancelled = false;
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      controller.enqueue(new Uint8Array(4096).fill(pulls));
    },
    cancel() {
      cancelled = true;
    },
  });
  const response = new Response(body, {
    headers: {
      "content-disposition": 'attachment; filename="tool.AppImage"',
      "content-length": "178163117",
      "content-type": "application/octet-stream",
      "x-release-id": "42",
    },
  });
  Object.defineProperty(response, "url", {
    value: "https://release-assets.example.test/asset?signature=secret",
  });
  const f = fixture(vi.fn(async () => response));

  const result = await read(f);
  const text = result.map((block) => (block.type === "text" ? block.text : "")).join("\n");

  expect(text).toContain("Unsupported binary response");
  expect(text).not.toContain("the remaining body was not downloaded");
  expect(text.match(/application\/octet-stream/gu)).toHaveLength(1);
  expect(text.match(/178163117/gu)).toHaveLength(1);
  expect(text).toContain('content-disposition: attachment; filename="tool.AppImage"');
  expect(text).toContain(source);
  expect(text).toContain("tool.AppImage");
  expect(text).toContain("application/octet-stream");
  expect(text).toContain("178163117");
  expect(text).toContain("x-release-id: 42");
  expect(text).toContain("Preview");
  expect(text).not.toContain("signature=secret");
  expect(cancelled).toBe(true);
  expect(pulls).toBeLessThan(10);
  expect(f.host.convert).not.toHaveBeenCalled();
  expect(f.browser.load).not.toHaveBeenCalled();
});

test.each(["", "PK-small-preview"])(
  "does not claim an unreturned remainder for a complete binary body %j",
  async (body) => {
    const f = fixture(
      vi.fn(
        async () =>
          new Response(body, {
            headers: { "content-type": "application/zip", "content-length": String(body.length) },
          }),
      ),
    );
    const result = await read(f);
    const text = result.map((block) => (block.type === "text" ? block.text : "")).join("\n");
    expect(text).toContain(`Preview: first ${body.length} bytes (hex).`);
    expect(text).not.toContain("remaining body");
    expect(text).not.toContain("Headers:");
    if (body.length === 0) expect(text).toContain("(empty body)");
    else expect(text).toContain("|PK-small-preview|");
    expect(f.host.convert).not.toHaveBeenCalled();
    expect(f.browser.load).not.toHaveBeenCalled();
  },
);

test.each(["status", "empty"])(
  "reports both failures when browser is missing after %s",
  async (mode) => {
    const f = fixture(
      mode === "empty"
        ? vi.fn(
            async () => new Response("<html></html>", { headers: { "content-type": "text/html" } }),
          )
        : undefined,
    );
    f.host.convert.mockResolvedValueOnce(empty);
    f.browser.load.mockRejectedValue(
      new Error(
        "No system Chrome or Chromium executable was found. Install Chrome/Chromium or set PI_AGENT_IDE_BROWSER_PATH.",
      ),
    );
    await expect(read(f)).rejects.toThrow(
      /HTTP read failed .*browser fallback failed: .*PI_AGENT_IDE_BROWSER_PATH/,
    );
    expect(f.browser.load).toHaveBeenCalledOnce();
  },
);

test("does not return empty browser output as success", async () => {
  const f = fixture();
  f.host.convert.mockResolvedValue(empty);
  await expect(read(f)).rejects.toThrow("Browser read returned empty content");
  expect(f.browser.load).toHaveBeenCalledOnce();
});

test("caller cancellation prevents browser fallback", async () => {
  const controller = new AbortController();
  const f = fixture(
    vi.fn(async () => {
      controller.abort(new Error("cancelled"));
      throw controller.signal.reason;
    }),
  );
  await expect(read(f, controller.signal)).rejects.toThrow("cancelled");
  expect(f.browser.load).not.toHaveBeenCalled();
});

test("HTTP timeout gives the browser a fresh deadline", async () => {
  const f = fixture(
    vi.fn(
      (_url: string | URL | Request, options?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), {
            once: true,
          });
        }),
    ),
  );
  await expect(read(f, undefined, 20)).resolves.toEqual(rendered);
  expect(f.browser.load).toHaveBeenCalledOnce();
});
