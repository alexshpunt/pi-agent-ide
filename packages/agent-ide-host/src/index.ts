import type { ImageContent, JsonValue, TextContent } from "@earendil-works/pi-ai";

/** The channel on which the modules of the IDE find each other, whatever order they load in. */
export interface HostEvents {
  emit(channel: string, data: unknown): void;
  /** Returns the function that ends the subscription. */
  on(channel: string, handler: (data: unknown) => void): () => void;
}

/**
 * What the logic of the IDE needs from the program that runs it. The `ExtensionAPI` of Pi satisfies
 * this interface as it is, and a program without Pi implements it itself. Add a member only when
 * the logic uses it, because each one is work for every host.
 */
export interface Host {
  readonly events: HostEvents;
  /** Runs when the session ends. Release here what the session holds. */
  on(event: "session_shutdown", handler: () => void | Promise<void>): () => void;
  /** The value of a command-line flag, or `undefined` when nobody registered it. */
  getFlag(name: string): boolean | string | undefined;
}

/** What a tool returns: `content` for the model, `structuredContent` for a script. */
export interface ToolResult<T> {
  content: (TextContent | ImageContent)[];
  details: T;
  structuredContent?: JsonValue;
  isError?: boolean;
}
