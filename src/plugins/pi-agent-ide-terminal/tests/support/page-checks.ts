import { expect } from "vitest";

import {
  must,
  type Wire,
} from "#src/plugins/pi-agent-ide-terminal/tests/support/bridge-harness.ts";
import { BRIDGE_LIMITS } from "#src/plugins/pi-agent-ide-terminal/src/bridge/protocol.ts";

export const REPLACEMENT = "\uFFFD";

/** A PTY ends lines with CR LF; the manager keeps both in the log, the tests compare with LF. */
export const lf = (text: string) => text.replaceAll("\r\n", "\n");

/**
 * Pages come newest first. They are contiguous byte ranges of the log, each page's text is
 * exactly its range, no page splits a code point, and none is larger than the limit allows.
 */
export function checkPages(pages: readonly Wire[], log: Buffer, limit: number): void {
  const clamped = Math.min(Math.max(4, limit), BRIDGE_LIMITS.maxPageBytes);
  expect(pages.at(0)?.result?.to).toBe(log.length);
  expect(pages.at(-1)?.result?.from).toBe(0);
  for (const [index, page] of pages.entries()) {
    const result = must(page.result, "result");
    const text = result.text ?? "";
    expect(text).not.toContain(REPLACEMENT);
    expect(Buffer.byteLength(text)).toBe(must(result.to, "to") - must(result.from, "from"));
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(clamped);
    expect(Buffer.from(text).equals(log.subarray(result.from, result.to))).toBe(true);
    expect(result.size).toBe(log.length);
    if (index > 0) expect(pages[index - 1]?.result?.from).toBe(result.to);
    if (index < pages.length - 1) expect(result.nextBefore).toBe(`b:${result.from}`);
    else expect(result.nextBefore).toBeUndefined();
  }
}
