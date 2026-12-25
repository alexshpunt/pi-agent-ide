import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";

import type { ReadToolResult } from "#src/api/tools/read.ts";
import { limitReadOutput } from "#src/core/tools/read/output-truncation.ts";
import { createReadTool } from "#src/core/tools/tool-read.ts";
test("an oversized pre-read resource retains its whole page for bounded byte reads", async () => {
  const read = createReadTool();
  const page = `Lines 1–1:\n${"x".repeat(65_536)}\nNext: fixture:next`;
  read.registerContributions("large-resource", {
    handlers: [
      {
        stage: "pre-read",
        handler(context) {
          const source = context.request.path;
          return source === "fixture:page" || source === "fixture:next"
            ? {
                kind: "return",
                result: {
                  content: [{ type: "text", text: source === "fixture:page" ? page : "next page" }],
                  details: { source, resolvedBy: "fixture" },
                },
              }
            : { kind: "continue", context };
        },
      },
    ],
  });
  try {
    const result = await read.execute({ path: "fixture:page" }, { cwd: process.cwd() });
    const block = result.content[0];
    if (block?.type !== "text") throw new Error("Missing continuation");
    const action = /("raw:[^"\n]+") [^\n]*?offset=(\d+)[^\n]*?limit=(\d+)/u.exec(block.text);
    if (action === null) throw new Error("Missing bounded raw recovery");
    const source = JSON.parse(action[1] ?? "") as string;
    expect(block.text).toContain("Next: fixture:next");
    expect(block.text.indexOf("raw:")).toBeLessThan(block.text.indexOf("Next: fixture:next"));
    let offset = Number(action[2]);
    const shown = "Lines 1–1:";
    expect(block.text.startsWith(shown)).toBe(true);
    const chunks: number[] = [...Buffer.from(shown)];
    expect(chunks.length).toBe(offset);
    const limit = Number(action[3]);
    for (;;) {
      const recovered = await read.execute(
        { path: source, offset, limit },
        { cwd: process.cwd() },
        "script",
      );
      if (recovered.script?.kind !== "bytes") throw new Error("Missing saved bytes");
      chunks.push(...recovered.script.bytes);
      offset += recovered.script.bytes.length;
      if (offset >= recovered.script.totalBytes) break;
      if (recovered.script.bytes.length === 0) throw new Error("Byte recovery stalled");
    }
    const restored = Buffer.from(chunks).toString();
    expect(restored).toBe(page);
    const next = /Next: (\S+)/u.exec(restored)?.[1];
    if (next === undefined) throw new Error("Missing resource continuation");
    const nextPage = await read.execute({ path: next }, { cwd: process.cwd() });
    expect(nextPage.content).toEqual([{ type: "text", text: "next page" }]);
  } finally {
    await read.dispose();
  }
});

function sourceResult(source: string, resolvedBy: string, content: string): ReadToolResult {
  return {
    content: [{ type: "text", text: content }],
    details: { source, resolvedBy, startLine: 7, endLine: 7, totalLines: 7, lines: [] },
    script: { kind: "text", source, content, lines: [], startLine: 7, endLine: 7, totalLines: 7 },
  };
}

test("an oversized local line offers an executable original-byte read without returning partial text", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "oversized-read-"));
  const read = createReadTool();
  const source = path.join(cwd, 'quoted " source.txt');
  const content = "é".repeat(30000);
  try {
    await writeFile(source, content);
    const original = sourceResult(source, "filesystem", content);
    const result = await limitReadOutput(original, { path: source, views: ["anchors"] });
    const block = result.content[0];
    if (block?.type !== "text") throw new Error("Expected the oversized-line notice");
    const action = /("(?:[^"\\\r\n]|\\.)*")[^\n]*?offset=(\d+)[^\n]*?limit=(\d+)/u.exec(block.text);
    if (action === null) throw new Error("Missing bounded raw recovery");
    const rawSource: unknown = JSON.parse(action[1] ?? "");
    if (typeof rawSource !== "string") throw new Error("Expected a raw source string");
    expect(rawSource).toBe(`raw:${source}`);
    const bytes = await read.execute(
      { path: rawSource, offset: Number(action[2]), limit: Number(action[3]) },
      { cwd },
    );
    expect(bytes.isError).not.toBe(true);
    expect(bytes.script).toMatchObject({
      kind: "bytes",
      byteOffset: 0,
      byteLength: 4096,
      totalBytes: 60000,
      bytes: [...Buffer.from(content).subarray(0, 4096)],
    });
    expect(result.script).toBe(original.script);
    expect(result.details.truncation).toMatchObject({
      firstLineExceedsLimit: true,
      outputLines: 0,
    });
    expect(result.details.lines).toEqual([]);
  } finally {
    await read.dispose();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("an oversized jq value asks for a narrower filter and retains its full saved output", async () => {
  const content = JSON.stringify("y".repeat(60000));
  const base = sourceResult("/data/values.json", "filesystem", content);
  const original = { ...base, details: { ...base.details, startLine: 1 } };
  const saved: string[] = [];
  const result = await limitReadOutput(
    original,
    { path: original.details.source, views: ["jq:.payload"] },
    async (text) => {
      saved.push(text);
      return "temp:saved";
    },
  );
  const block = result.content[0];
  if (block?.type !== "text") throw new Error("Missing transformed output notice");
  expect(block.text).toContain("jq");
  expect(block.text).toContain("temp:saved");
  expect(block.text).not.toContain("raw:");
  expect(block.text).not.toContain(content);
  expect(saved).toEqual([content]);
  expect(result.script).toBe(original.script);
  expect(result.details.temporarySource).toBe("temp:saved");
  expect(result.details.truncation?.outputLines).toBe(0);
});

test("directory and nonlocal oversized output do not offer an invalid raw file read", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "oversized-directory-"));
  try {
    for (const [source, resolvedBy] of [
      [cwd, "filesystem"],
      ["https://example.test/page", "http"],
    ] as const) {
      const result = await limitReadOutput(sourceResult(source, resolvedBy, "x".repeat(60000)), {
        path: source,
        views: resolvedBy === "http" ? ["jq:."] : undefined,
      });
      const block = result.content[0];
      if (block?.type !== "text") throw new Error("Missing oversized output notice");
      expect(block.text).not.toContain("raw:");
      expect(block.text).not.toContain("x".repeat(60000));
      expect(result.details.truncation).toMatchObject({
        outputLines: 0,
        firstLineExceedsLimit: true,
      });
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
