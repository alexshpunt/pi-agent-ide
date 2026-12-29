/** What the script function `read` asks for: a whole value, or its elements through functions. */
export interface ReadRequest {
  readonly path: string;
  /** Source text of the function. It runs next to the data, without the variables of the script. */
  readonly filter?: string;
  readonly map?: string;
}

export interface ReadImage {
  readonly type: "image";
  readonly data: string;
  readonly mimeType: string;
}

/** What the `read` tool answers to the function that runs in the Codemode sandbox. */
export type ReadReply =
  | { readonly text: string }
  | { readonly names: readonly string[] }
  | { readonly image: ReadImage; readonly note: string }
  /** Base64 of a file that is no text, no directory and no image. */
  | { readonly bytes: string; readonly type: string }
  /** What `filter` and `map` returned. */
  | { readonly elements: readonly unknown[] }
  /** Elements for the functions to go through in the sandbox. */
  | { readonly unfiltered: readonly string[] }
  | { readonly failed: string };

export interface ReadOptions {
  readonly filter?: (element: string, index: number) => unknown;
  readonly map?: (element: string, index: number) => unknown;
}

/**
 * Creates `read` inside the Codemode sandbox. Its source text is injected into scripts, so it must
 * stay self-contained: it may not use anything declared outside its own body.
 */
export function createSandboxRead(
  call: (request: ReadRequest) => Promise<ReadReply>,
  show: (image: ReadImage) => void,
  mediaTools: () => readonly string[],
  decode: (base64: string) => Uint8Array,
) {
  const describe = (value: ReadImage | Uint8Array, text: () => string): void => {
    for (const name of ["toJSON", "toString"])
      Object.defineProperty(value, name, { value: text, enumerable: false });
  };

  /** An image that a script prints or returns shows itself, and not its base64. */
  const imageOf = (image: ReadImage, note: string): ReadImage => {
    const value = { ...image };
    let shown = false;
    describe(value, () => {
      if (!shown) show(image);
      shown = true;
      return `[${note}]`;
    });
    return value;
  };

  const bytesOf = (source: string, base64: string, type: string): Uint8Array => {
    const bytes = decode(base64);
    const helpers = /^(?:audio|video)\//u.test(type) ? mediaTools() : [];
    const help = helpers.length > 0 ? `. ${helpers.join(" and ")} can show it` : "";
    describe(bytes, () => `[${source}: ${type}, ${bytes.length} bytes${help}]`);
    return bytes;
  };

  const through = async (
    elements: readonly string[],
    { filter, map }: ReadOptions,
  ): Promise<unknown[]> => {
    const results: unknown[] = [];
    for (const [index, element] of elements.entries())
      if (filter === undefined || (await filter(element, index)))
        results.push(map === undefined ? element : await map(element, index));
    return results;
  };

  const optionsOf = (options: unknown): ReadOptions => {
    // `paths.map(read)` passes an index, and `readFile` of Node takes an encoding.
    if (options === null || typeof options !== "object") return {};
    for (const [name, value] of Object.entries(options)) {
      if (name !== "filter" && name !== "map")
        throw new TypeError(
          `read has no ${name}. read(source) returns the whole value, and read(source, { filter, map }) goes through its lines.`,
        );
      if (value !== undefined && typeof value !== "function")
        throw new TypeError(`${name} must be a function (element, index) => value.`);
    }
    return options;
  };

  return async (
    input: string | { readonly path: string },
    second?: ReadOptions | number | string,
  ): Promise<unknown> => {
    // The frame of this function comes first. The script needs the line that called it.
    const frames = (new Error("").stack ?? "").split("\n").filter((line) => /^\s*at /u.test(line));
    // Pi's own tool takes one object. Models call it that way as `tools.read({ path })`.
    const { path: source, ...rest } = typeof input === "object" ? { ...input } : { path: input };
    if (typeof source !== "string")
      throw new TypeError("Call read(source) with a path or an address.");
    const functions = optionsOf(second ?? rest);
    const { filter, map } = functions;
    const reply = await call({
      path: source,
      ...(filter !== undefined && { filter: filter.toString() }),
      ...(map !== undefined && { map: map.toString() }),
    });
    if (!("failed" in reply)) {
      if ("text" in reply) return reply.text;
      if ("names" in reply) return reply.names;
      if ("image" in reply) return imageOf(reply.image, reply.note);
      if ("bytes" in reply) return bytesOf(source, reply.bytes, reply.type);
      if ("elements" in reply) return reply.elements;
      return through(reply.unfiltered, functions);
    }
    const error = new Error(reply.failed);
    // As in every QuickJS stack, the message is not a part of it.
    error.stack = frames.slice(1).join("\n");
    throw error;
  };
}
