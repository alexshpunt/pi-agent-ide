import { truncateHead } from "@earendil-works/pi-coding-agent";
import type { SourceViewBlock } from "pi-agent-ide/api/code-view";
import { AstOutlineManager } from "./outline.ts";

export interface OverflowOutlineRequest {
  readonly source: string;
  readonly cwd: string;
  readonly lines: readonly string[];
  readonly budget: { readonly maxBytes: number; readonly maxLines: number };
}

/** Builds the same bounded overview in either the current process or an isolated process. */
export async function buildOverflowOutline(
  request: OverflowOutlineRequest,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const { source, cwd, lines, budget } = request;
  const format = (outline: SourceViewBlock): string =>
    [
      `Code overview of ${outline.path}, source lines 1-${outline.totalLines}: the requested text exceeded the output limit.`,
      `Some source text is omitted. Read ${JSON.stringify(source)} with offset and limit for exact source text.`,
      ...outline.renderedLines.map(
        (line) => `${line.sourceLine?.lineNumber ?? "…"} | ${line.text}`,
      ),
    ].join("\n");
  const outline = await new AstOutlineManager(12).readDocumentOutline(
    source,
    cwd,
    lines,
    (candidate) => {
      signal?.throwIfAborted();
      if (candidate.renderedLines.length + 2 > budget.maxLines) return false;
      return !truncateHead(format(candidate), budget).truncated;
    },
  );
  const result = format(outline);
  return truncateHead(result, budget).truncated ? undefined : result;
}
