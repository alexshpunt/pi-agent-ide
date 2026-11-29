import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  truncateHead,
} from "@earendil-works/pi-coding-agent";
import type { ReadOutputReducer, ReadPostReadHandler } from "pi-agent-read/api/tools/read";
import { isSupportedOutlinePath } from "./ast/outline.ts";
import { buildOverflowOutline } from "./ast/overflow-outline.ts";
import { buildIsolatedOverflowOutline } from "./ast/isolated-overflow.ts";

/** Large WASM parses permanently grow the in-process linear memory, even after deleting the tree. */
const ISOLATED_OVERVIEW_MIN_CHARS = 512 * 1024;

/** Builds a compact source view from recorded text, never from a newer filesystem snapshot. */
export const reduceAstReadOutput: ReadOutputReducer = async (result, context, budget) => {
  const { source, resolvedBy, lines, totalLines, startLine } = result.details;
  if (
    source === undefined ||
    (resolvedBy !== "filesystem" && !source.startsWith("ssh://")) ||
    lines === undefined ||
    lines.length !== totalLines ||
    (startLine !== undefined && startLine !== 1)
  )
    return undefined;
  try {
    if (!isSupportedOutlinePath(source)) return undefined;
    context.signal?.throwIfAborted();
    const sourceLines = lines.map((line) => line.content);
    const request = { source, cwd: context.cwd, lines: sourceLines, budget };
    const size = sourceLines.reduce((total, line) => total + line.length + 1, 0);
    const text =
      size >= ISOLATED_OVERVIEW_MIN_CHARS
        ? await buildIsolatedOverflowOutline(request, context.signal)
        : await buildOverflowOutline(request, context.signal);
    context.signal?.throwIfAborted();
    if (text === undefined) return undefined;
    return {
      // The outline is presentation only; structured readers still receive exact source data.
      script: result.script,
      content: [{ type: "text", text }],
      details: { source, resolvedBy: "ast-overflow" },
    };
  } catch {
    context.signal?.throwIfAborted();
    return undefined;
  }
};

/** Present an overflowing read window as an outline without losing its source data. */
export function createAstOverflowHandler(): ReadPostReadHandler {
  return async (context) => {
    const { state, result } = context;
    const block = result?.content.length === 1 ? result.content[0] : undefined;
    if (
      context.audience === "script" ||
      context.outputLimit === "none" ||
      result === undefined ||
      state?.contentKind !== "text" ||
      (state.resolvedBy !== "filesystem" && !state.source.startsWith("ssh://")) ||
      block?.type !== "text" ||
      !truncateHead(block.text).truncated
    )
      return { kind: "continue", context };
    const reduced = await reduceAstReadOutput(
      {
        ...result,
        details: {
          ...result.details,
          source: state.source,
          resolvedBy: state.resolvedBy,
          lines: state.text.lines,
          startLine: 1,
          totalLines: state.text.lines.length,
        },
      },
      context.resolverContext,
      { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES },
    );
    return reduced === undefined
      ? { kind: "continue", context }
      : {
          kind: "continue",
          context,
          // Keep canonical data added by other post-read transforms, including source targets.
          transform: (result) => ({ ...reduced, script: result.script }),
        };
  };
}
