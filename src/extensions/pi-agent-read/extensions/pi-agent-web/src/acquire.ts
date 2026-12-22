/**
 * Shared HTTP(S) acquisition for the web provider and media extraction.
 *
 * One place owns the request headers, redirect policy, timeout and caller cancellation.
 * Callers decide what to do with the response bytes; the browser fallback policy stays
 * with the web read resolver and media extraction never enables it.
 */

const WEB_USER_AGENT =
  "Mozilla/5.0 (compatible; Pi-LPT/1.0; +https://github.com/alexshpunt/sasha-pi)";
const WEB_ACCEPT =
  "text/html,application/xhtml+xml,application/pdf,application/json,text/plain,image/*,*/*;q=0.8";
const DEFAULT_TIMEOUT_MS = 30_000;

export interface WebAcquireOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly fetch?: typeof globalThis.fetch;
}

export interface AcquiredWebBytes {
  readonly requestedUrl: string;
  readonly finalUrl: string;
  readonly status: number;
  readonly statusText: string;
  readonly mediaType?: string;
  readonly bytes: Uint8Array;
}

export class WebAcquisitionLimitError extends Error {
  readonly limitBytes: number;

  constructor(limitBytes: number) {
    super(`HTTP response exceeds the download limit of ${limitBytes} bytes`);
    this.name = "WebAcquisitionLimitError";
    this.limitBytes = limitBytes;
  }
}

/** Fetch one HTTP(S) URL with bounded body download and no browser fallback. */
export async function acquireWebBytes(
  source: string,
  options: WebAcquireOptions = {},
): Promise<AcquiredWebBytes> {
  let url: URL;
  try {
    url = new URL(source);
  } catch (error) {
    throw new TypeError(`Invalid HTTP source ${source}`, { cause: error });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError(`Unsupported web URL protocol: ${url.protocol}`);
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("Web timeout must be a positive finite number");
  }
  if (
    options.maxBytes !== undefined &&
    (!Number.isFinite(options.maxBytes) || options.maxBytes <= 0)
  ) {
    throw new TypeError("Web download limit must be a positive finite number");
  }

  const operation = createWebOperationSignal(options.signal, timeoutMs, "Media download");
  try {
    operation.signal.throwIfAborted();
    const response = await sendWebRequest(url, operation.signal, options.fetch ?? globalThis.fetch);
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    const bytes = await readBoundedBody(response, options.maxBytes, operation.signal);
    operation.signal.throwIfAborted();
    const mediaType = response.headers.get("content-type") ?? undefined;
    return {
      requestedUrl: url.href,
      finalUrl: response.url.length === 0 ? url.href : response.url,
      status: response.status,
      statusText: response.statusText,
      ...(mediaType !== undefined && { mediaType }),
      bytes,
    };
  } finally {
    operation.dispose();
  }
}

/** Send the one GET the web provider uses, including redirects and browser-like headers. */
export function sendWebRequest(
  url: URL,
  signal: AbortSignal,
  fetchResource: typeof globalThis.fetch,
): Promise<Response> {
  return fetchResource(url, {
    method: "GET",
    redirect: "follow",
    signal,
    headers: {
      "User-Agent": WEB_USER_AGENT,
      Accept: WEB_ACCEPT,
      "Accept-Language": "en-US,en;q=0.5",
    },
  });
}

async function readBoundedBody(
  response: Response,
  maxBytes: number | undefined,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (maxBytes !== undefined) {
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new WebAcquisitionLimitError(maxBytes);
    }
  }
  if (response.body === null) return new Uint8Array();

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const part = await reader.read();
      if (part.done) break;
      total += part.value.length;
      if (maxBytes !== undefined && total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new WebAcquisitionLimitError(maxBytes);
      }
      chunks.push(part.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

export interface WebOperationSignal {
  readonly signal: AbortSignal;
  dispose(): void;
}

/** Combine caller cancellation with one timeout for a web operation. */
export function createWebOperationSignal(
  parent: AbortSignal | undefined,
  timeoutMs: number,
  timeoutLabel = "Web read",
): WebOperationSignal {
  const controller = new AbortController();
  const abortFromParent = (): void => {
    controller.abort(abortReason(parent));
  };
  const timeout = setTimeout(() => {
    controller.abort(timeoutError(timeoutMs, timeoutLabel));
  }, timeoutMs);
  timeout.unref();

  if (parent?.aborted === true) {
    abortFromParent();
  } else {
    parent?.addEventListener("abort", abortFromParent, { once: true });
  }

  return {
    signal: controller.signal,
    dispose(): void {
      clearTimeout(timeout);
      parent?.removeEventListener("abort", abortFromParent);
    },
  };
}

function abortReason(signal: AbortSignal | undefined): Error {
  return signal?.reason instanceof Error ? signal.reason : abortError();
}

function abortError(): Error {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

function timeoutError(timeoutMs: number, label: string): Error {
  const error = new Error(`${label} timed out after ${timeoutMs}ms`);
  error.name = "TimeoutError";
  return error;
}
