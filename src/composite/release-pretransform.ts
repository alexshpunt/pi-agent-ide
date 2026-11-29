import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import Module from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { debuglog } from "node:util";

const debug = debuglog("pi-agent-ide-loader");
const supportedHashes = {
  factory: "a80e7f04d21d4ef5c540287e41d6ab36dbff73132620e1894cd83425bb1e62a7",
  runtime: "a0b3b8d5e06a0519c66b62179e29200533057920f6f11370546e979dacd24c49",
  babel: "b3bc89a8dc40860fb6a7a78512bdfe5976c6253e6ded74b7d96ece803cac8701",
} as const;

export interface PretransformTemplate {
  readonly filename: string;
  readonly sourceHash: string;
  readonly sentinel: string;
  readonly sync: string;
  readonly async: string;
}

interface TransformInput {
  filename?: string;
  source?: string;
  async?: boolean;
  ts?: boolean;
  jsx?: boolean;
  interopDefault?: boolean;
  babel?: Record<string, unknown>;
}
interface TransformResult {
  code: string;
  error?: unknown;
}
interface JitiOptions {
  fsCache?: boolean | string;
  rebuildFsCache?: boolean;
  sourceMaps?: boolean;
  interopDefault?: boolean;
  jsx?: boolean;
  transformOptions?: unknown;
  transform?: (input: TransformInput) => TransformResult;
}
interface JitiLike {
  options: JitiOptions;
}
interface CachedModule {
  exports: { createJiti?: (id: string, options: { fsCache: boolean }) => JitiLike };
}

function sha256(source: string | Buffer): string {
  return createHash("sha256").update(source).digest("hex");
}

function hasModuleCache(value: unknown): value is { _cache: Record<string, CachedModule> } {
  return (
    (typeof value === "function" || (typeof value === "object" && value !== null)) &&
    "_cache" in value && typeof value._cache === "object" && value._cache !== null
  );
}

/** Only the exact transformer used to produce the shipped templates is safe to reuse. */
export function identifyPretransformHost(value: unknown): string {
  if (process.platform !== "linux") return "platform";
  if (typeof value !== "function" && (typeof value !== "object" || value === null)) return "loader";
  const options = (value as { options?: JitiOptions }).options;
  if (
    !options?.fsCache ||
    options.rebuildFsCache ||
    options.sourceMaps ||
    options.interopDefault !== true ||
    options.jsx ||
    options.transformOptions !== undefined ||
    typeof options.transform !== "function"
  )
    return "options";
  if (!hasModuleCache(Module)) return "transformer";
  for (const [filename, module] of Object.entries(Module._cache)) {
    if (!filename.endsWith(`${path.sep}jiti${path.sep}lib${path.sep}jiti.cjs`)) continue;
    try {
      const root = path.dirname(path.dirname(filename));
      if (
        sha256(readFileSync(filename)) !== supportedHashes.factory ||
        sha256(readFileSync(path.join(root, "dist/jiti.cjs"))) !== supportedHashes.runtime ||
        sha256(readFileSync(path.join(root, "dist/babel.cjs"))) !== supportedHashes.babel
      )
        continue;
      const candidate = module.exports.createJiti?.(filename, { fsCache: false });
      if (candidate?.options.transform === options.transform) return "supported";
    } catch {
      // A missing, inaccessible, or unfamiliar installation must use the host transformer.
    }
  }
  return "transformer";
}

export function relocatePretransform(
  template: PretransformTemplate,
  source: string,
  filename: string,
  async: boolean,
): string | undefined {
  if (
    typeof template.filename !== "string" ||
    typeof template.sourceHash !== "string" ||
    typeof template.sentinel !== "string" ||
    typeof template.sync !== "string" ||
    typeof template.async !== "string" ||
    template.sentinel !== path.posix.join("/__pi_agent_ide_pretransform__/dist", template.filename) ||
    path.basename(filename) !== template.filename ||
    sha256(source) !== template.sourceHash
  ) return undefined;
  const sentinel = template.sentinel;
  const replacements = [
    [JSON.stringify(pathToFileURL(sentinel).href), JSON.stringify(pathToFileURL(filename).href)],
    [JSON.stringify(sentinel), JSON.stringify(filename)],
    [JSON.stringify(path.dirname(sentinel)), JSON.stringify(path.dirname(filename))],
  ] as const;
  let code = async ? template.async : template.sync;
  for (const [from, to] of replacements) code = code.replaceAll(from, to);
  return code;
}

/** Keep Pi's jiti evaluation and aliases, substituting only verified, unchanged bundle chunks. */
export async function loadWithPretransforms<T>(
  loader: unknown,
  directory: string,
  load: () => Promise<T>,
): Promise<T> {
  const reason = identifyPretransformHost(loader);
  if (reason !== "supported") {
    debug("%j", { event: "release-pretransform", mode: "fallback", reason });
    return load();
  }
  let templates: Record<string, PretransformTemplate>;
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(path.join(directory, "pretransforms.json"), "utf8"),
    );
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("Invalid pretransform artifact");
    templates = parsed as Record<string, PretransformTemplate>;
  } catch {
    debug("%j", { event: "release-pretransform", mode: "fallback", reason: "artifact" });
    return load();
  }
  const options = (loader as JitiLike).options;
  const originalTransform = options.transform;
  if (originalTransform === undefined) {
    debug("%j", { event: "release-pretransform", mode: "fallback", reason: "transformer" });
    return load();
  }
  const originalCache = options.fsCache;
  let transformed = 0;
  let fallbackChunks = 0;
  options.fsCache = false;
  options.transform = (input) => {
    if (
      input.filename &&
      input.source !== undefined &&
      path.dirname(input.filename) === directory &&
      !input.ts &&
      !input.jsx &&
      input.interopDefault === true &&
      Object.keys(input.babel ?? {}).length === 0
    ) {
      const template = templates[path.basename(input.filename)];
      if (template) {
        const code = relocatePretransform(
          template,
          input.source,
          input.filename,
          input.async === true,
        );
        if (code !== undefined) {
          transformed++;
          return { code };
        }
      }
    }
    if (input.filename && path.dirname(input.filename) === directory) fallbackChunks++;
    return originalTransform(input);
  };
  try {
    return await load();
  } finally {
    options.transform = originalTransform;
    options.fsCache = originalCache;
    debug("%j", { event: "release-pretransform", mode: transformed ? (fallbackChunks ? "mixed" : "precompiled") : "fallback", reason: transformed ? "verified" : "no-matching-chunks", transformed, fallbackChunks });
  }
}
