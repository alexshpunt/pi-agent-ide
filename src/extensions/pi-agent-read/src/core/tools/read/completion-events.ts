import type {
  ReadCompletionEvent,
  ReadCompletionListener,
  ReadRequest,
  ReadToolResult,
} from "#src/api/tools/read.ts";
import { lastShownReadLine } from "#src/core/tools/read/output-truncation.ts";

interface ReadCall {
  readonly toolCallId: string;
  readonly cwd: string;
  readonly nested: boolean;
  readonly request: ReadRequest;
}

/** One event per Resource that a successful Read result returned. */
export function readCompletionEvents(
  result: ReadToolResult,
  call: ReadCall,
): ReadCompletionEvent[] {
  const parts = result.details.resources ?? [result];
  return parts.flatMap((part) => {
    const { source, resolvedBy } = part.details;
    if (part.isError === true || part.details.failure !== undefined) return [];
    if (source === undefined || resolvedBy === undefined) return [];
    const text = shownText(part);
    return [
      {
        toolCallId: call.toolCallId,
        cwd: call.cwd,
        nested: call.nested,
        requestedSource: call.request.path ?? source,
        resourceSource: source,
        resolvedBy,
        request: call.request,
        ...(text !== undefined && { text }),
      },
    ];
  });
}

function shownText(result: ReadToolResult): ReadCompletionEvent["text"] {
  const { startLine, endLine, totalLines, truncation } = result.details;
  if (startLine === undefined || endLine === undefined || totalLines === undefined) return;
  const truncated = truncation?.truncated === true ? truncation : undefined;
  const script = result.script?.kind === "text" ? result.script : undefined;
  const lastShown =
    truncated === undefined || script === undefined
      ? undefined
      : lastShownReadLine(script, truncated)?.lineNumber;
  return {
    startLine,
    endLine: lastShown ?? endLine,
    totalLines,
    complete: truncated === undefined && startLine <= 1 && endLine >= totalLines,
  };
}

/** Run listeners in registration order. A listener cannot change the result, so its errors are ignored. */
export async function notifyReadListeners(
  listeners: readonly ReadCompletionListener[],
  events: readonly ReadCompletionEvent[],
): Promise<void> {
  for (const event of events) {
    for (const listener of listeners) {
      try {
        await listener(event);
      } catch {
        // The Read already succeeded; observers only watch it.
      }
    }
  }
}
