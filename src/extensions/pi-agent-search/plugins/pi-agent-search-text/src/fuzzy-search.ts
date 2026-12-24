import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import {
  FuzzyVocabulary,
  fuzzyLimits,
  rankFuzzyIdentifiers,
  type FuzzyResult,
  type FuzzyCandidate,
  type SearchEnvironment,
} from "pi-agent-search/api/search";
import { ripgrepScope, searchText, type TextSearchRequest } from "#src/search-backend.ts";
import { resolveRipgrepExecutable, RipgrepStderr } from "#src/ripgrep.ts";
import { readableRoots } from "#src/unreadable-paths.ts";

/** Scan fresh names, then capture only bounded exact alternatives in the same scope. */
export async function searchFuzzy(
  request: TextSearchRequest,
  cwd: string,
  parent?: AbortSignal,
  environment?: SearchEnvironment,
): Promise<FuzzyResult | undefined> {
  const deadline = AbortSignal.timeout(fuzzyLimits.timeoutMs);
  const signal = parent === undefined ? deadline : AbortSignal.any([parent, deadline]);
  try {
    signal.throwIfAborted();
    if (environment !== undefined && environment.byteSize === undefined)
      return skipped("source owner cannot bound candidate snapshots");
    const vocabulary = await collectNames(request, cwd, signal, environment);
    if (vocabulary.limited)
      return skipped("name collection reached its byte or unique-name budget");
    const candidates: FuzzyCandidate[] = [];
    let snapshotBytes = 0;
    const sources = new Set<string>();
    for (const name of rankFuzzyIdentifiers(request.query, vocabulary.names)) {
      signal.throwIfAborted();
      const result = await searchFuzzyAlternative(
        { ...request, query: name.identifier },
        cwd,
        signal,
        environment,
      );
      if (result.matches.length === 0) {
        if (!result.complete)
          return skipped("candidate verification reached its byte budget before capturing a match");
        continue;
      }
      for (const match of result.matches) {
        if (sources.has(match.source)) continue;
        sources.add(match.source);
        snapshotBytes +=
          environment === undefined
            ? (await stat(match.source)).size
            : await ownedByteSize(environment, match.source, signal);
        if (snapshotBytes > fuzzyLimits.vocabularyBytes)
          return skipped("candidate source snapshots exceeded the byte budget");
      }
      candidates.push({ ...name, ...result });
    }
    return candidates.length === 0 ? undefined : { status: "ready", candidates };
  } catch (error) {
    parent?.throwIfAborted();
    return skipped(
      deadline.aborted
        ? "extra search reached its time budget"
        : `extra search failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
/** Replay only a candidate's exact spelling, with the same capture and time bounds. */
export async function searchFuzzyAlternative(
  request: TextSearchRequest,
  cwd: string,
  parent?: AbortSignal,
  environment?: SearchEnvironment,
) {
  const deadline = AbortSignal.timeout(fuzzyLimits.timeoutMs);
  const signal = parent === undefined ? deadline : AbortSignal.any([parent, deadline]);
  const result = await searchText(
    { ...request, regex: false, caseSensitive: true, wholeWord: true },
    cwd,
    signal,
    { matches: fuzzyLimits.matchesPerCandidate, bytes: fuzzyLimits.verificationBytes },
    environment,
  );
  // The search of the query itself reports the paths this scope could not read.
  return { matches: result.matches.filter(isWholeIdentifierMatch), complete: result.complete };
}

/**
 * Whether an exact alternative's match is a whole identifier. Ripgrep's word boundary includes
 * letters, digits and underscore, but treats a dollar sign as punctuation.
 */
export function isWholeIdentifierMatch(match: {
  readonly lineText: string;
  readonly startColumn: number;
  readonly endColumn: number;
}): boolean {
  return match.lineText[match.startColumn - 1] !== "$" && match.lineText[match.endColumn] !== "$";
}
async function ownedByteSize(
  environment: SearchEnvironment,
  source: string,
  signal: AbortSignal,
): Promise<number> {
  if (environment.byteSize === undefined)
    throw new Error("Source owner cannot bound candidate snapshots");
  return environment.byteSize(source, signal);
}
function skipped(message: string): FuzzyResult {
  return { status: "skipped", message, candidates: [] };
}

async function collectNames(
  request: TextSearchRequest,
  cwd: string,
  signal: AbortSignal,
  environment?: SearchEnvironment,
  vocabulary = new FuzzyVocabulary(),
): Promise<FuzzyVocabulary> {
  if (request.paths !== undefined) {
    // Each listed path adds its names to one vocabulary with one budget. The search of the
    // query itself reports the paths this leaves out.
    const { roots } =
      environment === undefined
        ? await readableRoots(request.paths, (root) => path.resolve(cwd, root), cwd, "content")
        : { roots: request.paths };
    for (const root of roots) {
      if (vocabulary.limited) break;
      await collectNames(
        { ...request, paths: undefined, path: root },
        cwd,
        signal,
        environment,
        vocabulary,
      );
    }
    return vocabulary;
  }
  const scope = await ripgrepScope(request, cwd, environment, signal);
  if (environment !== undefined) {
    const controller = new AbortController();
    const ownedSignal = AbortSignal.any([signal, controller.signal]);
    try {
      const result = await environment.runLines(
        [
          "--only-matching",
          "--no-filename",
          "--case-sensitive",
          ...scope.arguments,
          "--",
          "[A-Za-z_$][A-Za-z0-9_$]*",
          scope.target,
        ],
        scope.cwd,
        (name) => {
          if (controller.signal.aborted) return;
          if (vocabulary.account(Buffer.byteLength(name) + 1)) vocabulary.add(name);
          if (vocabulary.limited) controller.abort();
        },
        ownedSignal,
      );
      // Names come only from paths ripgrep could read; the search reports the others.
      const stderr = new RipgrepStderr();
      stderr.write(result.stderr);
      if (!vocabulary.limited && stderr.failed(result.code))
        throw new Error(stderr.message || "Ripgrep failed.");
    } catch (error) {
      signal.throwIfAborted();
      if (!vocabulary.limited) throw error;
    }
    return vocabulary;
  }
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(
      resolveRipgrepExecutable(),
      [
        "--only-matching",
        "--no-filename",
        "--case-sensitive",
        ...scope.arguments,
        "--",
        "[A-Za-z_$][A-Za-z0-9_$]*",
        scope.target,
      ],
      { cwd: scope.cwd, stdio: ["ignore", "pipe", "pipe"] },
    );
    let token = "";
    let oversized = false;
    const stderr = new RipgrepStderr();
    const abort = (): void => {
      child.kill();
    };
    const cleanup = (): void => {
      signal.removeEventListener("abort", abort);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      if (!vocabulary.account(chunk.length)) {
        child.kill();
        return;
      }
      // ASCII tokens only: keep at most 80 bytes across stream chunks, not full lines.
      for (const byte of chunk) {
        if (byte === 10) {
          if (!oversized) vocabulary.add(token);
          token = "";
          oversized = false;
          if (vocabulary.limited) {
            child.kill();
            break;
          }
        } else if (!oversized) {
          if (token.length === fuzzyLimits.identifierLength) {
            token = "";
            oversized = true;
          } else token += String.fromCharCode(byte);
        }
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr.write(chunk);
    });
    child.once("error", (error) => {
      cleanup();
      reject(error);
    });
    child.once("close", (code) => {
      cleanup();
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      // Names come only from paths ripgrep could read; the search reports the others.
      if (!vocabulary.limited && stderr.failed(code)) {
        reject(new Error(stderr.message || `ripgrep exited with code ${String(code)}`));
        return;
      }
      resolve(vocabulary);
    });
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}
