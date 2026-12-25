import type { AgentContent } from "#src/content.ts";

export type ContentCapability = "read" | "write";

export interface ContentTarget {
  readonly provider: string;
  readonly capability: ContentCapability;
}

export interface ContentInput {
  readonly source: string;
  readonly bytes: Uint8Array;
  readonly mediaType?: string;
}

/** How many leading bytes of a file `ContentFile.head` holds, unless the file is shorter. */
export const CONTENT_FILE_HEAD_BYTES = 4096;

/** A local file that a converter may open itself, so the provider does not load it. */
export interface ContentFile {
  readonly source: string;
  /** Local path of the file. */
  readonly path: string;
  readonly size: number;
  readonly head: Uint8Array;
}

/** What a program run on another machine produced. */
export interface ContentProgramResult {
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  readonly exitCode: number;
}

/**
 * A file on another machine. It has no local path, so it never reaches `tryConvertFile`; a
 * converter reads it by running a program where the file is.
 */
export interface ContentRemoteFile {
  readonly source: string;
  /** The machine that holds the file, as a message names it, such as `SSH target build`. */
  readonly machine: string;
  readonly size: number;
  readonly head: Uint8Array;
  /**
   * Run a program on that machine without a shell. `args` gets the path the file has there, which
   * means nothing on this machine. Aborting `signal` stops the program; `maxBytes` bounds its
   * output. Resolves to undefined when the machine has no such program.
   */
  run(
    program: string,
    args: (path: string) => readonly string[],
    options: { readonly signal?: AbortSignal; readonly maxBytes: number },
  ): Promise<ContentProgramResult | undefined>;
}

export interface ContentConversionContext {
  readonly signal?: AbortSignal;
}

export type ContentConversionAttempt =
  | { readonly kind: "not-handled" }
  | { readonly kind: "converted"; readonly content: AgentContent }
  | { readonly kind: "failed"; readonly error: unknown };

export interface ContentDescription {
  readonly id: string;
  readonly description: string;
}

export interface ContentConverter {
  readonly id: string;
  readonly description: string;
  tryConvert(
    input: ContentInput,
    context: ContentConversionContext,
  ): Promise<ContentConversionAttempt>;
  /**
   * Convert a local file without loading it; `not-handled` leaves it to `tryConvert`. This runs
   * before any `tryConvert`, so claim only what `head` identifies and no other converter takes.
   */
  tryConvertFile?(
    file: ContentFile,
    context: ContentConversionContext,
  ): Promise<ContentConversionAttempt>;
  /** `tryConvertFile` for a file on another machine; the same rules apply to `head`. */
  tryConvertRemoteFile?(
    file: ContentRemoteFile,
    context: ContentConversionContext,
  ): Promise<ContentConversionAttempt>;
}

export interface ContentConverterRegistration {
  readonly target: ContentTarget;
  readonly converter: ContentConverter;
  readonly priority?: number;
}
