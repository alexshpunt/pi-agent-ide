import type { ReadReply } from "#src/api/script-read.ts";
import type { ReadToolResult } from "#src/api/tools/read.ts";
import type { ReadValueResult } from "./read-value.ts";

/** The result of a `read` in a script. The user sees one line, and the script gets the reply. */
export function valueResult({ reply, source, resolvedBy }: ReadValueResult): ReadToolResult {
  const failed = "failed" in reply;
  const lines = "text" in reply ? reply.text.split("\n").length : undefined;
  return {
    content: [{ type: "text", text: summaryOf(reply, lines) }],
    details: {
      ...(source !== undefined && { source }),
      ...(resolvedBy !== undefined && { resolvedBy }),
      ...(lines !== undefined && { startLine: 1, endLine: lines, totalLines: lines }),
    },
    structuredContent: { status: "success", data: { reply }, errors: [] },
    ...(failed && { isError: true }),
  } as ReadToolResult;
}

function summaryOf(reply: ReadReply, lines: number | undefined): string {
  if ("failed" in reply) return reply.failed;
  if (lines !== undefined) return `${lines} lines`;
  if ("names" in reply) return `${reply.names.length} names`;
  if ("image" in reply) return reply.note;
  if ("bytes" in reply) return `${reply.type}, ${Buffer.byteLength(reply.bytes, "base64")} bytes`;
  if ("elements" in reply) return `${reply.elements.length} selected`;
  return "";
}
