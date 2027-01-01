import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { HostTool } from "agent-ide-host";
import { scriptResult } from "pi-agent-resource";
import { Type, type Static } from "typebox";

import type { ReadCompletionEvent, ReadCompletionListener } from "#src/api/read-plugin.ts";
import type { ReadReply } from "#src/api/script-read.ts";
import { readDeclaration } from "#src/api/read-declaration.build-time.ts";
import type { ReadPlugins } from "./plugins.ts";
import { firstLines } from "./first-lines.ts";
import { readValue } from "./value/read-value.ts";

/** What the function `read` in the sandbox asks for. */
const readSchema = Type.Object({
  path: Type.String(),
  filter: Type.Optional(Type.String()),
  map: Type.Optional(Type.String()),
});

export type ReadRequest = Static<typeof readSchema>;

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
): HostTool<typeof readSchema, ReadDetails> {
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
      return [readDeclaration, ...addressesOf(plugins)].join("\n");
    },
    parameters: readSchema,
    outputSchema: {},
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

/** Longer examples would push other functions out of the description that Claude Code shows. */
const MAX_EXAMPLES = 400;

/** What the model learns about the addresses of the sources that are there. */
function addressesOf({ resolvers }: ReadPlugins): string[] {
  const named = resolvers.flatMap(({ example, help }) =>
    example === undefined ? [] : [{ example, help: help ?? example }],
  );
  if (named.length === 0) return [];
  const examples = named.map(({ example }) => example).join(", ");
  const short = named.map(({ help }) => help).join(", ");
  const addresses = examples.length > MAX_EXAMPLES ? short : examples;
  const scheme = resolvers.find(({ help }) => help !== undefined)?.help;
  const forms = scheme === undefined ? "" : ` A scheme alone, such as ${scheme}, shows its forms.`;
  return [`// read also takes ${addresses}.${forms}`];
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
  const { content, shown, total } = firstLines(text);
  const rest = `[The first ${shown} of ${total} lines. A script gets all of them from read(source).]`;
  return [{ type: "text", text: shown < total ? `${content}\n${rest}` : content }];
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
