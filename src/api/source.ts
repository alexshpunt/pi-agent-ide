import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  ResourceError,
  type AgentContent,
  type Resource,
  type ResourceResolver,
} from "pi-agent-resource";

import { connectReadPlugin, READ_API_VERSION, READ_PROTOCOL } from "./read.ts";
import {
  connectTextEditorPlugin,
  TEXT_EDITOR_API_VERSION,
  TEXT_EDITOR_PROTOCOL,
} from "./text-editor.ts";

export { addressLines, queryOf, wordsOf } from "./address-lines.ts";

export interface SourceContext {
  readonly cwd: string;
  readonly signal?: AbortSignal;
}

/** Texts that live behind addresses, such as `github:owner/repo/issues/12`. */
export interface TextSource {
  /** The start of each address, with its colon, such as `github:`. */
  readonly scheme: string;
  /**
   * The most common address, such as `github:owner/repo/issues/12`. The model sees it in the
   * description of `read`, so `read` of the scheme alone must return a short help with all forms.
   */
  readonly example: string;
  /**
   * The complete text of an address. An error that it throws reaches the script with its message, so
   * the message says what is wrong and shows the correct form of the address.
   */
  read(address: string, context: SourceContext): Promise<string>;
  /**
   * Saves the complete text. `before` is the text that the change started from, or undefined when a
   * script replaces the text without a look at it. Compare it with the current text and throw
   * `new SourceError(message, "changed")` if they differ. Returns the address of a text that it
   * created. Without `write`, all addresses are read-only.
   */
  write?(
    address: string,
    text: string,
    before: string | undefined,
    context: SourceContext,
  ): Promise<string | void>;
}

/** A write that saved nothing. After `changed`, `edit` runs its function again on the new text. */
export class SourceError extends Error {
  readonly reason: "changed" | "refused";

  constructor(message: string, reason: "changed" | "refused") {
    super(message);
    this.name = "SourceError";
    this.reason = reason;
  }
}

/** Gives scripts the addresses of a source: `read`, `edit` and `write` then work with its texts. */
export async function registerSource(pi: ExtensionAPI, source: TextSource): Promise<void> {
  const id = source.scheme.replace(/:$/u, "");
  if (!/^[a-z][a-z0-9+.-]*:$/u.test(source.scheme))
    throw new Error(`A scheme needs lowercase letters and a colon, such as github:. Got ${id}.`);
  const owns = (address: unknown): address is string =>
    typeof address === "string" && address.startsWith(source.scheme);

  await Promise.all([
    connectReadPlugin(pi, {
      protocol: READ_PROTOCOL,
      apiVersion: READ_API_VERSION,
      id,
      setup(api) {
        api.addResolver({
          priority: -200,
          example: source.example,
          resolver: resolverOf(id, owns, (address, context) => ({
            source: address,
            read: async (operation) =>
              contentOf(await source.read(address, { ...context, ...operation })),
          })),
        });
      },
    }),
    connectTextEditorPlugin(pi, {
      protocol: TEXT_EDITOR_PROTOCOL,
      apiVersion: TEXT_EDITOR_API_VERSION,
      id,
      setup(api) {
        api.addResolver({
          priority: -200,
          resolver: resolverOf(id, owns, (address, context) => editable(source, address, context)),
        });
        api.tool("write").addSemanticHandler({
          matches: (input) => owns(pathOf(input)),
          async execute(context, input) {
            const address = String(pathOf(input));
            const text = fieldOf(input, "content");
            if (typeof text !== "string")
              throw failureOf(new SourceError("Write a text.", "refused"), address);
            const created = await save(source, address, text, undefined, context);
            return {
              source: created ?? address,
              summary: created === undefined ? `Saved ${address}.` : `Created ${created}.`,
              data: { kind: "source", effect: "applied" },
            };
          },
        });
      },
    }),
  ]);
}

function resolverOf(
  id: string,
  owns: (address: unknown) => address is string,
  resourceOf: (address: string, context: SourceContext) => Resource,
): ResourceResolver {
  return {
    id,
    tryResolve(address, { cwd, signal }) {
      if (!owns(address)) return Promise.resolve({ kind: "not-handled" });
      const context = { cwd, ...(signal !== undefined && { signal }) };
      return Promise.resolve({ kind: "resolved", resource: resourceOf(address, context) });
    },
  };
}

/** One text during one edit: it is read once, and saved against what was read. */
function editable(source: TextSource, address: string, context: SourceContext): Resource {
  let known: string | undefined;
  return {
    source: address,
    // The text belongs to a service: no formatter and no language server looks at it.
    skipPostEdit: true,
    async read(operation) {
      try {
        known ??= await source.read(address, { ...context, ...operation });
      } catch (error) {
        throw failureOf(error, address, "not-applied");
      }
      return contentOf(known);
    },
    async write(content, operation) {
      const text = content.map((block) => (block.type === "text" ? block.text : "")).join("");
      await save(source, address, text, known, { ...context, ...operation });
      known = text;
    },
  };
}

async function save(
  source: TextSource,
  address: string,
  text: string,
  before: string | undefined,
  context: SourceContext,
): Promise<string | undefined> {
  try {
    if (source.write === undefined)
      throw new SourceError(`${source.scheme} is read-only.`, "refused");
    return (await source.write(address, text, before, context)) ?? undefined;
  } catch (error) {
    throw failureOf(error, address);
  }
}

const MAX_REASON = 500;

function failureOf(
  error: unknown,
  address: string,
  effect: "not-applied" | "unknown" = "unknown",
): unknown {
  if (error instanceof ResourceError) return error;
  if (!(error instanceof Error) || error.name === "AbortError") return error;
  const reason = "reason" in error ? error.reason : undefined;
  const refused = reason === "changed" || reason === "refused";
  return new ResourceError(
    reason === "changed" ? "RESOURCE_CHANGED" : "SOURCE_FAILED",
    address,
    refused ? "not-applied" : effect,
    { metadata: { providerReason: error.message.slice(0, MAX_REASON) } },
  );
}

function contentOf(text: string): AgentContent {
  return [{ type: "text", text }];
}

function pathOf(input: unknown): unknown {
  return fieldOf(input, "path");
}

function fieldOf(input: unknown, name: string): unknown {
  return input !== null && typeof input === "object"
    ? (Object.getOwnPropertyDescriptor(input, name)?.value as unknown)
    : undefined;
}
