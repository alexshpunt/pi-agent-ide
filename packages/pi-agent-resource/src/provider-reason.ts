const MAX_PROVIDER_REASON = 500;

/** Explicit public diagnostics. Arbitrary provider details are never metadata. */
export interface ResourceErrorMetadata {
  /**
   * Why this failure happened, shown to the agent and user beside its code. Set it only to a
   * sentence of the provider's extension or to the error message of its service, never to content
   * that other people wrote.
   */
  readonly providerReason?: string;
}

/**
 * A failure's own reason followed by the provider's sentence, when it has one. A sentence that begins
 * with the address says everything, unless the reader must know that the effect is unknown.
 */
export function withProviderReason(reason: string, error: unknown): string {
  const sentence = resourceErrorMetadataOf(error)?.providerReason;
  if (sentence === undefined) return reason;
  const ended = (text: string) => `${text.replace(/[.!?]+$/u, "")}.`;
  const source = own(error, "source");
  if (
    typeof source === "string" &&
    sentence.startsWith(source) &&
    own(error, "effect") === "not-applied"
  )
    return ended(sentence);
  return `${ended(reason)} ${ended(sentence)}`;
}

/** Copies only the sentence of the provider, and never runs a getter of a foreign object. */
export function resourceErrorMetadataOf(value: unknown): ResourceErrorMetadata | undefined {
  try {
    const providerReason = own(own(value, "metadata"), "providerReason");
    return typeof providerReason === "string" &&
      providerReason !== "" &&
      providerReason.length <= MAX_PROVIDER_REASON
      ? Object.freeze({ providerReason })
      : undefined;
  } catch {
    // Optional metadata cannot replace the owning failure when a foreign object is unreadable.
    return undefined;
  }
}

function own(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object") return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}
