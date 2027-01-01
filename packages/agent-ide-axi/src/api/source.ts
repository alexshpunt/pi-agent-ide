import type { Host } from "agent-ide-host";
import {
  readFileRange,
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

export type { Host } from "agent-ide-host";
export { addressLines, queryOf, wordsOf } from "#src/api/address-lines.ts";

export interface SourceContext {
  readonly cwd: string;
  readonly signal?: AbortSignal;
}

/** Texts that live behind addresses, such as `github:owner/repo/issues/12`. */
export interface TextSource {
  /** The start of each address, such as `github:` or `task://`. */
  readonly scheme: string;
  /**
   * The most common address, such as `github:owner/repo/issues/12`. The model sees it in the
   * description of `read`. A getter can give undefined while the addresses do not work, such as in a
   * project without a store: then the description does not name them.
   */
  readonly example: string | undefined;
  /**
   * All forms of the addresses, for the model. `read` of the scheme without `//` returns this text,
   * such as `read("task:")`, and the description of `read` sends the model there.
   */
  readonly help: string;
  /**
   * The complete text of an address. An error that it throws reaches the script with its message, so
   * the message says what is wrong and shows the correct form of the address.
   */
  read(address: string, context: SourceContext): Promise<string>;
  /**
   * The local file that has the text of an address, or undefined to use `read`. A script can then
   * go through a text of any size with `filter`.
   */
  file?(address: string, context: SourceContext): Promise<string | undefined>;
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
export async function registerSource(host: Host, source: TextSource): Promise<void> {
  const id = source.scheme.replace(/:(?:\/\/)?$/u, "");
  const scheme = `${id}:`;
  if (!/^[a-z][a-z0-9+.-]*:(?:\/\/)?$/u.test(source.scheme))
    throw new Error(`A scheme needs lowercase letters and a colon, such as github:. Got ${id}.`);
  const owns = (address: unknown): address is string =>
    typeof address === "string" && address.startsWith(scheme);
  // A source cuts the scheme off by its length, so `task:LPT-12` would become another address.
  const complete = (address: string): string => {
    if (address.startsWith(source.scheme)) return address;
    const reason = `Start it with ${source.scheme}. read("${scheme}") shows all forms.`;
    throw failureOf(new SourceError(reason, "refused"), address);
  };

  await Promise.all([
    connectReadPlugin(host, {
      protocol: READ_PROTOCOL,
      apiVersion: READ_API_VERSION,
      id,
      setup(api) {
        api.addResolver({
          priority: -200,
          get example() {
            return source.example;
          },
          help: scheme,
          resolver: resolverOf(id, owns, (address, context) =>
            address === scheme
              ? helpOf(source, address)
              : readable(source, complete(address), context),
          ),
        });
      },
    }),
    connectTextEditorPlugin(host, {
      protocol: TEXT_EDITOR_PROTOCOL,
      apiVersion: TEXT_EDITOR_API_VERSION,
      id,
      setup(api) {
        api.addResolver({
          priority: -200,
          resolver: resolverOf(id, owns, (address, context) =>
            editable(source, complete(address), context),
          ),
        });
        api.addAddressWriter({
          scheme,
          write: async (address, text, context) =>
            save(source, complete(address), text, undefined, context),
        });
      },
    }),
  ]);
}

function resolverOf(
  id: string,
  owns: (address: unknown) => address is string,
  resourceOf: (address: string, context: SourceContext) => Resource | Promise<Resource>,
): ResourceResolver {
  return {
    id,
    async tryResolve(address, { cwd, signal }) {
      if (!owns(address)) return { kind: "not-handled" };
      const context = { cwd, ...(signal !== undefined && { signal }) };
      return { kind: "resolved", resource: await resourceOf(address, context) };
    },
  };
}

function helpOf({ help }: TextSource, address: string): Resource {
  return { source: address, read: () => Promise.resolve(contentOf(help)) };
}

async function readable(
  source: TextSource,
  address: string,
  context: SourceContext,
): Promise<Resource> {
  const file = await source.file?.(address, context);
  return {
    source: address,
    read: async (operation) => contentOf(await source.read(address, { ...context, ...operation })),
    ...(file !== undefined && {
      readBytes: (offset: number, limit: number | undefined) => readFileRange(file, offset, limit),
    }),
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
        if (source.write === undefined) throw readOnly(source);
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
    if (source.write === undefined) throw readOnly(source);
    return (await source.write(address, text, before, context)) ?? undefined;
  } catch (error) {
    throw failureOf(error, address);
  }
}

function readOnly(source: TextSource): SourceError {
  return new SourceError(`${source.scheme} is read-only.`, "refused");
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
