import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { truncateHead, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { scriptResult } from "pi-agent-resource";
import { toolCallHeader } from "pi-agent-tool-ui";
import { Type } from "typebox";

import type { ReadCompletionEvent, ReadCompletionListener } from "#src/api/read-plugin.ts";
import type { ReadReply } from "#src/api/script-read.ts";
import type { ReadPlugins } from "./plugins.ts";
import { readValue } from "./value/read-value.ts";

const DESCRIPTION =
  'Global function read(source): returns the whole value of a file, a folder, a web page or another address, also over SSH: text as a string, a folder as an array of names, an image for image(), any other file as a Uint8Array. read(source, { filter, map }) goes through the lines of a large file and returns an array. Example: await read("big.log", { filter: line => line.includes("ERROR"), map: (line, index) => `${index + 1}: ${line}` }).';

/** What the function `read` in the sandbox asks for. */
const readSchema = Type.Object({
  path: Type.String(),
  filter: Type.Optional(Type.String()),
  map: Type.Optional(Type.String()),
});

export interface ReadDetails {
  readonly source?: string;
  readonly resolvedBy?: string;
  /** The line for the person when the content is the value itself. */
  readonly summary?: string;
}

/** `stored` is the text as the file has it, with its line endings. */
type TextObserver = (source: string, stored: string, cwd: string) => Promise<void>;

/** Creates the tool behind the script function `read`. */
export function createReadTool(
  plugins: ReadPlugins,
  onText: TextObserver,
): ToolDefinition<typeof readSchema, ReadDetails> {
  return {
    name: "read",
    label: "read",
    exposure: "direct",
    namespace: { name: "ide_files", description: "Read, create and change files." },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    get description() {
      const examples = plugins.resolvers.flatMap(({ example }) => example ?? []);
      const [scheme] = examples[0]?.match(/^[^:]+:/u) ?? [];
      const addresses =
        scheme === undefined
          ? ""
          : ` Texts of services have addresses: ${examples.join(", ")}. read("${scheme}") shows all their forms.`;
      return `${DESCRIPTION}${addresses}`;
    },
    parameters: readSchema,
    outputSchema: {},
    renderCall: ({ path }, theme, context) =>
      toolCallHeader(
        context.lastComponent,
        {
          tool: "read",
          primary: { text: path, color: "accent", truncate: "start" },
          expanded: context.expanded,
        },
        theme,
      ),
    renderResult(result, _options, theme, context) {
      const [block] = result.content;
      const text = result.details.summary ?? (block?.type === "text" ? block.text : "");
      return new Text(theme.fg(context.isError ? "error" : "muted", text), 0, 0);
    },
    async execute(toolCallId, request, signal, _onUpdate, { cwd }) {
      const { reply, source, resolvedBy, stored } = await readValue(
        request,
        { cwd, audience: "script", ...(signal !== undefined && { signal }) },
        plugins,
      );
      if (source !== undefined && resolvedBy !== undefined && !("failed" in reply)) {
        if (stored !== undefined) await onText(source, stored, cwd);
        await notify(plugins.listeners, {
          toolCallId,
          cwd,
          requestedSource: request.path,
          resourceSource: source,
          resolvedBy,
          complete: request.filter === undefined && request.map === undefined,
        });
      }
      const summary = summaryOf(reply);
      const result = scriptResult({ ...reply }, summary, {
        ...(source !== undefined && { source }),
        ...(resolvedBy !== undefined && { resolvedBy }),
      });
      const value = isScriptCall(toolCallId) ? undefined : contentOf(reply);
      return value === undefined
        ? result
        : { ...result, content: value, details: { ...result.details, summary } };
    },
  };
}

/** Pi numbers the calls of a script below the call of Codemode, such as `call_x/1`. */
function isScriptCall(toolCallId: string): boolean {
  return toolCallId.includes("/");
}

/** The value for a model that calls the tool by habit, without a script. */
function contentOf(reply: ReadReply): (TextContent | ImageContent)[] | undefined {
  if ("image" in reply) return [{ type: "text", text: reply.note }, reply.image];
  const text = "text" in reply ? reply.text : "names" in reply ? reply.names.join("\n") : undefined;
  if (text === undefined) return undefined;
  const { content, truncated, outputLines, totalLines } = truncateHead(text);
  const rest = `[The first ${outputLines} of ${totalLines} lines. A script gets all of them from read(source).]`;
  return [{ type: "text", text: truncated ? `${content}\n${rest}` : content }];
}

/** One line for the person. The script gets the reply. */
function summaryOf(reply: ReadReply): string {
  if ("failed" in reply) return reply.failed;
  if ("text" in reply) return counted(reply.text.split("\n").length, "line");
  if ("names" in reply) return counted(reply.names.length, "name");
  if ("image" in reply) return reply.note;
  if ("bytes" in reply) return `${reply.type}, ${Buffer.byteLength(reply.bytes, "base64")} bytes`;
  if ("elements" in reply) return `${reply.elements.length} selected`;
  return `${counted(reply.unfiltered.length, "element")} for the script`;
}

function counted(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

async function notify(
  listeners: readonly ReadCompletionListener[],
  event: ReadCompletionEvent,
): Promise<void> {
  for (const listener of listeners) {
    try {
      await listener(event);
    } catch {
      // The read already succeeded. A listener only watches it.
    }
  }
}
