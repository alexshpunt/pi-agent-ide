import {
  isContentConversionAttempt,
  isContentConversionContext,
  isContentConverterRegistration,
  isContentFile,
  isContentInput,
  isContentRemoteFile,
  isContentTarget,
} from "./validation.ts";

import type {
  ContentConversionContext,
  ContentConverter,
  ContentConverterRegistration,
  ContentDescription,
  ContentFile,
  ContentInput,
  ContentRemoteFile,
  ContentTarget,
} from "./content-converter.ts";
import type { AgentContent } from "#src/content.ts";

interface RegisteredConverter {
  readonly converter: ContentConverter;
  readonly priority: number;
  readonly order: number;
}

export interface ContentRunner {
  readonly target: ContentTarget;
  register(registration: ContentConverterRegistration): void;
  listDescriptions(): readonly ContentDescription[];
  convert(input: ContentInput, context: ContentConversionContext): Promise<AgentContent>;
  /** Content of a file a converter takes from its path; undefined when its bytes are needed. */
  convertFile(
    file: ContentFile,
    context: ContentConversionContext,
  ): Promise<AgentContent | undefined>;
  /** `convertFile` for a file on another machine. */
  convertRemoteFile(
    file: ContentRemoteFile,
    context: ContentConversionContext,
  ): Promise<AgentContent | undefined>;
}

export class UnsupportedContentError extends Error {
  readonly source: string;
  readonly target: ContentTarget;

  constructor(source: string, target: ContentTarget) {
    super(`No content converter for ${source} in ${target.provider}/${target.capability}`);
    this.name = "UnsupportedContentError";
    this.source = source;
    this.target = target;
  }
}

export function createContentRunner(target: ContentTarget): ContentRunner {
  if (!isContentTarget(target)) {
    throw new TypeError("Invalid content target");
  }

  const stableTarget: ContentTarget = { ...target };
  const converters: RegisteredConverter[] = [];
  const snapshotConverters = (): RegisteredConverter[] =>
    [...converters].sort(
      (left, right) => left.priority - right.priority || left.order - right.order,
    );

  /** The content of the first converter in order that takes the source. */
  const firstConverted = async (
    context: ContentConversionContext,
    tryConverter: (converter: ContentConverter) => Promise<unknown> | undefined,
  ): Promise<AgentContent | undefined> => {
    if (!isContentConversionContext(context)) {
      throw new TypeError("Invalid content conversion context");
    }

    throwIfAborted(context.signal);
    const snapshot = snapshotConverters();

    for (const { converter } of snapshot) {
      throwIfAborted(context.signal);
      const pending = tryConverter(converter);

      if (pending === undefined) {
        continue;
      }

      const attempt: unknown = await pending;
      throwIfAborted(context.signal);

      if (!isContentConversionAttempt(attempt)) {
        throw new TypeError(`Content converter ${converter.id} returned an invalid outcome`);
      }

      if (attempt.kind === "not-handled") {
        continue;
      }

      if (attempt.kind === "failed") {
        throw attempt.error;
      }

      return attempt.content;
    }

    return undefined;
  };

  return {
    target: stableTarget,
    register(registration): void {
      if (!isContentConverterRegistration(registration)) {
        throw new TypeError("Invalid content converter registration");
      }

      if (!targetsEqual(stableTarget, registration.target)) {
        throw new Error(
          `Content converter ${registration.converter.id} targets ` +
            `${registration.target.provider}/${registration.target.capability}, not ` +
            `${stableTarget.provider}/${stableTarget.capability}`,
        );
      }

      if (converters.some(({ converter }) => converter.id === registration.converter.id)) {
        throw new Error(
          `Content converter ${registration.converter.id} is already registered for ` +
            `${stableTarget.provider}/${stableTarget.capability}`,
        );
      }

      converters.push({
        converter: registration.converter,
        priority: registration.priority ?? 0,
        order: converters.length,
      });
    },
    listDescriptions(): readonly ContentDescription[] {
      return snapshotConverters().map(({ converter }) => ({
        id: converter.id,
        description: converter.description,
      }));
    },
    async convert(input, context): Promise<AgentContent> {
      if (!isContentInput(input)) {
        throw new TypeError("Invalid content input");
      }

      const content = await firstConverted(context, (converter) =>
        converter.tryConvert(input, context),
      );

      if (content === undefined) {
        throw new UnsupportedContentError(input.source, stableTarget);
      }

      return content;
    },
    async convertFile(file, context): Promise<AgentContent | undefined> {
      if (!isContentFile(file)) {
        throw new TypeError("Invalid content file");
      }

      return firstConverted(context, (converter) => converter.tryConvertFile?.(file, context));
    },
    async convertRemoteFile(file, context): Promise<AgentContent | undefined> {
      if (!isContentRemoteFile(file)) {
        throw new TypeError("Invalid remote content file");
      }

      return firstConverted(context, (converter) =>
        converter.tryConvertRemoteFile?.(file, context),
      );
    },
  };
}

export function targetsEqual(left: ContentTarget, right: ContentTarget): boolean {
  return left.provider === right.provider && left.capability === right.capability;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  signal?.throwIfAborted();
}
