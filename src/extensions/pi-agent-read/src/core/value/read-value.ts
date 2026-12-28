import path from "node:path";
import { isUtf8 } from "node:buffer";

import {
  CONTENT_FILE_HEAD_BYTES,
  type AgentContent,
  type Resource,
  type ResourceResolver,
  type ResourceResolverContext,
  withProviderReason,
} from "pi-agent-resource";
import { textConvention } from "pi-agent-text";

import type { ReadFunctions, ReadReply } from "#src/api/script-read.ts";
import type { ReadResourceGuardRegistration } from "#src/api/tools/read.ts";
import { binaryType } from "./file-type.ts";
import { runLineWorker, type FileBytes } from "./run-line-worker.ts";

/** More makes a script slow, and no agent needs such a text as a whole. */
export const MAX_VALUE_BYTES = 32 * 1024 * 1024;
/** Below this size, the way into the sandbox takes less time than a worker thread. */
const MAX_UNFILTERED_BYTES = 128 * 1024;

export interface ReadValueRequest {
  readonly path: string;
  readonly value: ReadFunctions;
}

export interface ReadValueResult {
  readonly reply: ReadReply;
  readonly source?: string;
  readonly resolvedBy?: string;
  /** The complete text of the source as it is stored. */
  readonly stored?: string;
}

/** The value of a source for a script, or the reason why there is none. */
export async function readValue(
  request: ReadValueRequest,
  context: ResourceResolverContext,
  resolvers: readonly ResourceResolver[],
  guards: readonly ReadResourceGuardRegistration[],
): Promise<ReadValueResult> {
  let resolvedBy: string | undefined;
  let source: string | undefined;
  try {
    for (const resolver of resolvers) {
      context.signal?.throwIfAborted();
      const attempt = await resolver.tryResolve(request.path, context);
      if (attempt.kind === "not-handled") continue;
      if (attempt.kind === "failed") throw attempt.error;
      const { resource } = attempt;
      resolvedBy = resolver.id;
      source = resource.source;
      for (const guard of guards) {
        const outcome = await guard.guard({
          requestedSource: request.path,
          resourceSource: resource.source,
          resolvedBy,
          cwd: context.cwd,
          request: { path: request.path },
          audience: "script",
          ...(context.signal !== undefined && { signal: context.signal }),
        });
        if (outcome.kind === "rejected") throw new Error(`${request.path}: ${outcome.reason}`);
      }
      return { ...(await valueOf(resource, request, context)), source, resolvedBy };
    }
    throw new Error(`Nothing can read ${request.path}.`);
  } catch (error) {
    context.signal?.throwIfAborted();
    return {
      reply: { failed: reasonOf(error, request.path) },
      ...(source !== undefined && { source }),
      ...(resolvedBy !== undefined && { resolvedBy }),
    };
  }
}

function reasonOf(error: unknown, requested: string): string {
  if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT")
    return `${requested} does not exist.`;
  return withProviderReason(error instanceof Error ? error.message : String(error), error);
}

async function valueOf(
  resource: Resource,
  request: ReadValueRequest,
  context: ResourceResolverContext,
): Promise<Pick<ReadValueResult, "reply" | "stored">> {
  const byElement = request.value.filter !== undefined || request.value.map !== undefined;
  if (resource.readBytes !== undefined) return valueOfFile(resource, request, byElement, context);
  if (resource.read === undefined) throw new Error(`${request.path} cannot be read.`);

  const content = await resource.read(context);
  const names = resource.entries;
  if (names !== undefined) return { reply: byElement ? { unfiltered: names } : { names } };
  const image = imageReply(content, request.path);
  if (image !== undefined) {
    if (byElement) throw new Error(noLines(request.path, image.image.mimeType));
    return { reply: image };
  }
  const stored = textOf(content);
  const text = textConvention(stored).open(stored);
  if (!byElement) return { reply: { text } };
  return { reply: await elementsOf(bytesInMemory(Buffer.from(text)), request, context.signal) };
}

async function valueOfFile(
  resource: Resource,
  request: ReadValueRequest,
  byElement: boolean,
  context: ResourceResolverContext,
): Promise<Pick<ReadValueResult, "reply" | "stored">> {
  const read = async (offset: number, length: number) => {
    context.signal?.throwIfAborted();
    const range = await resource.readBytes?.(offset, length, context);
    if (range === undefined) throw new Error(`${request.path} has no bytes.`);
    return range;
  };
  const { bytes: head, totalBytes: size } = await read(0, CONTENT_FILE_HEAD_BYTES);
  const complete = head.length >= size;
  const type = head.includes(0) || (complete && !isUtf8(head)) ? binaryType(head) : undefined;

  if (type?.startsWith("image/") && resource.read !== undefined) {
    if (byElement) throw new Error(noLines(request.path, type));
    const image = imageReply(await resource.read(context), request.path);
    if (image !== undefined) return { reply: image };
  }
  if (byElement) {
    if (head.includes(0)) throw new Error(noLines(request.path, type));
    const file: FileBytes = complete
      ? bytesInMemory(head)
      : { size, read: async (offset, length) => (await read(offset, length)).bytes };
    return { reply: await elementsOf(file, request, context.signal) };
  }
  if (size > MAX_VALUE_BYTES)
    throw new Error(
      type === undefined
        ? `${request.path} has ${megabytes(size)}, too much for a script. Read only some lines with read(source, { filter: line => ... }), or use rg in bash.`
        : `${request.path} is ${type} with ${megabytes(size)}, too much for a script. Use a command in bash.`,
    );
  const bytes = complete
    ? head
    : Buffer.concat([head, (await read(head.length, size - head.length)).bytes]);
  if (type !== undefined || !isUtf8(bytes))
    return {
      reply: {
        bytes: Buffer.from(bytes).toString("base64"),
        type: type ?? binaryType(head),
      },
    };
  const stored = Buffer.from(bytes).toString("utf8");
  return { reply: { text: textConvention(stored).open(stored) }, stored };
}

/** Goes through the lines next to the data, or gives them to the sandbox if it must do it. */
async function elementsOf(
  file: FileBytes,
  { path: requested, value }: ReadValueRequest,
  signal: AbortSignal | undefined,
): Promise<ReadReply> {
  const lines = async (): Promise<ReadReply> => ({
    unfiltered: linesOf(Buffer.from(await file.read(0, file.size)).toString("utf8")),
  });
  if (file.size <= MAX_UNFILTERED_BYTES) return lines();
  const outcome = await runLineWorker(file, { ...value, maxResult: MAX_VALUE_BYTES }, signal);
  if ("json" in outcome) return { elements: JSON.parse(outcome.json) as unknown[] };
  if ("tooLarge" in outcome)
    throw new Error(
      `The selected lines of ${requested} have more than ${megabytes(MAX_VALUE_BYTES)}, too much for a script. Select fewer lines.`,
    );
  // The sandbox has the variables of the script. An error of the functions happens again there.
  if (file.size <= MAX_VALUE_BYTES) return lines();
  throw new Error(
    `${requested} has ${megabytes(file.size)}. The functions for such a file run outside of the script: ${outcome.refused}. Use no variables of the script and no async functions, and return plain values.`,
  );
}

function bytesInMemory(bytes: Uint8Array): FileBytes {
  return {
    size: bytes.length,
    read: (offset, length) => Promise.resolve(bytes.slice(offset, offset + length)),
  };
}

/** Lines without their breaks. A break at the end of the text starts no further line. */
function linesOf(stored: string): string[] {
  const lines = stored.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function imageReply(content: AgentContent, requested: string) {
  const image = content.find((block) => block.type === "image");
  if (image === undefined) return undefined;
  const { data, mimeType } = image;
  // The first line of the text only says that this is an image.
  const hints = textOf(content)
    .split("\n")
    .slice(1)
    .map((line) => line.replace(/^\[(?:Image: )?(.*?)\.?\]$/u, "$1"));
  const note = [`${path.basename(requested)}: ${mimeType}`, ...hints].join(". ");
  return { image: { type: "image" as const, data, mimeType }, note };
}

function textOf(content: AgentContent): string {
  return content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

function noLines(requested: string, type = "application/octet-stream"): string {
  return `${requested} is ${type}. filter and map go through lines of text or names of a folder.`;
}

function megabytes(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
