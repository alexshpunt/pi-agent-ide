import path from "node:path";
import {
  fuzzyLimits,
  isFuzzyResultData,
  type FuzzyCandidate,
  type FuzzyResultData,
} from "pi-agent-search/api/search";
import { pathToFileURL } from "node:url";

import { characterBoundary } from "pi-agent-text";

import type { PathReport, UnreadablePaths } from "#src/ripgrep.ts";
import type { TextSearchMatch } from "#src/search-session.ts";
import { planSearchPresentation } from "#src/search-presentation.ts";

export interface SearchResultRange {
  readonly from: number;
  readonly to: number;
}

export interface SearchResultLine {
  readonly lineNumber: number;
  readonly text: string;
  readonly matchCount: number;
  readonly ranges: readonly SearchResultRange[];
  readonly logicalMatchIds?: readonly string[];
}

export interface SearchResultGroup {
  readonly text: string;
  readonly matchCount: number;
}

export interface SearchResultFile {
  readonly path: string;
  readonly link: string;
  readonly matchCount: number;
  readonly uniqueLineCount?: number;
  readonly groups?: readonly SearchResultGroup[];
  readonly lines: readonly SearchResultLine[];
}

/** Bounded user-only source previews; not part of Search's agent-facing projection. */
export interface FuzzySearchPresentation {
  readonly fileCount: number;
  readonly groups: readonly {
    readonly identifier: string;
    readonly files: readonly SearchResultFile[];
  }[];
}
export interface SearchToolDetails {
  readonly sessionId?: string;
  readonly query: string;
  readonly matchCount: number;
  readonly fileCount: number;
  readonly complete: boolean;
  /** Files and matches retained internally but not shown within the item budget. */
  readonly omittedFileCount?: number;
  readonly omittedMatchCount?: number;
  readonly files: readonly SearchResultFile[];
  readonly fuzzy?: FuzzyResultData;
  readonly fuzzyPresentation?: FuzzySearchPresentation;
}

interface MutableSearchResultLine {
  readonly lineNumber: number;
  readonly text: string;
  readonly ranges: SearchResultRange[];
}

export function createSearchToolDetails(
  query: string,
  matches: readonly TextSearchMatch[],
  complete: boolean,
  cwd: string,
  sessionId?: string,
  detailBudget = 50,
): SearchToolDetails {
  const presentation = planSearchPresentation(matches, detailBudget);
  const fileCount = new Set(matches.map((match) => match.source)).size;
  const files = presentation.files.map((file): SearchResultFile =>
    file.kind === "detailed"
      ? createSearchResultFile(file.source, file.matches, cwd)
      : {
          path: displaySource(file.source, cwd),
          link: pathToFileURL(file.source).href,
          matchCount: file.matchCount,
          uniqueLineCount: file.uniqueLineCount,
          groups: file.groups.map(({ text, matchCount }) => ({ text, matchCount })),
          lines: [],
        },
  );

  return {
    ...(sessionId !== undefined && { sessionId }),
    query,
    matchCount: matches.length,
    fileCount,
    ...(presentation.files.length < fileCount
      ? {
          omittedFileCount: fileCount - files.length,
          omittedMatchCount:
            matches.length - files.reduce((count, file) => count + file.matchCount, 0),
        }
      : {}),
    complete,
    files,
  };
}

/** Keep short highlighted source windows for the TUI without changing agent results. */
export function createFuzzyPresentation(
  candidates: readonly FuzzyCandidate[],
  cwd: string,
): FuzzySearchPresentation {
  return {
    fileCount: new Set(
      candidates.flatMap((candidate) => candidate.matches.map((match) => match.source)),
    ).size,
    groups: candidates.map((candidate) => {
      const preview = createSearchToolDetails(
        candidate.identifier,
        candidate.matches.slice(0, fuzzyLimits.previewMatches),
        candidate.complete,
        cwd,
      );
      const files = preview.files.map((file) => {
        const lines = file.lines.map((line) => {
          const from = characterBoundary(line.text, Math.max(0, (line.ranges[0]?.from ?? 0) - 64));
          const to = characterBoundary(
            line.text,
            Math.min(line.text.length, (line.ranges[0]?.to ?? 0) + 64),
          );
          const prefix = from > 0 ? "…" : "";
          const ranges = line.ranges
            .filter((range) => range.from >= from && range.to <= to)
            .map((range) => ({
              from: range.from - from + prefix.length,
              to: range.to - from + prefix.length,
            }));
          return {
            ...line,
            text: prefix + line.text.slice(from, to) + (to < line.text.length ? "…" : ""),
            ranges,
            matchCount: ranges.length,
          };
        });
        return {
          ...file,
          lines,
          matchCount: lines.reduce((count, line) => count + line.matchCount, 0),
        };
      });
      return { identifier: candidate.identifier, files };
    }),
  };
}

function isFuzzyPresentation(value: unknown): value is FuzzySearchPresentation {
  return (
    isRecord(value) &&
    isCount(value.fileCount) &&
    Array.isArray(value.groups) &&
    value.groups.every(
      (group) =>
        isRecord(group) &&
        typeof group.identifier === "string" &&
        Array.isArray(group.files) &&
        group.files.every(isSearchResultFile),
    )
  );
}
export function isSearchToolDetails(value: unknown): value is SearchToolDetails {
  if (
    !isRecord(value) ||
    typeof value.query !== "string" ||
    !isCount(value.matchCount) ||
    !isCount(value.fileCount) ||
    (value.omittedFileCount !== undefined && !isCount(value.omittedFileCount)) ||
    (value.omittedMatchCount !== undefined && !isCount(value.omittedMatchCount)) ||
    typeof value.complete !== "boolean" ||
    (value.sessionId !== undefined && typeof value.sessionId !== "string") ||
    (value.fuzzy !== undefined && !isFuzzyResultData(value.fuzzy)) ||
    (value.fuzzyPresentation !== undefined && !isFuzzyPresentation(value.fuzzyPresentation)) ||
    !Array.isArray(value.files) ||
    !value.files.every(isSearchResultFile)
  ) {
    return false;
  }

  const files = value.files as readonly SearchResultFile[];
  return (
    value.fileCount === files.length + (value.omittedFileCount ?? 0) &&
    value.matchCount ===
      files.reduce((count, file) => count + file.matchCount, 0) + (value.omittedMatchCount ?? 0)
  );
}

function createSearchResultFile(
  source: string,
  matches: readonly TextSearchMatch[],
  cwd: string,
): SearchResultFile {
  const lines = new Map<number, MutableSearchResultLine>();

  for (const match of matches) {
    const current = lines.get(match.lineNumber);

    if (current !== undefined && current.text !== match.lineText) {
      throw new Error(
        `Search results disagree about line ${String(match.lineNumber)} in ${source}.`,
      );
    }

    const line = current ?? { lineNumber: match.lineNumber, text: match.lineText, ranges: [] };
    // A match that continues on later lines is highlighted to the end of its first line.
    line.ranges.push({
      from: match.startColumn,
      to: match.endLineNumber === undefined ? match.endColumn : match.lineText.length,
    });
    lines.set(match.lineNumber, line);
  }

  const resultLines = [...lines.values()]
    .sort((left, right) => left.lineNumber - right.lineNumber)
    .map((line): SearchResultLine => {
      const ranges = [...line.ranges].sort(
        (left, right) => left.from - right.from || left.to - right.to,
      );
      return {
        lineNumber: line.lineNumber,
        text: line.text,
        matchCount: ranges.length,
        ranges,
      };
    });

  return {
    path: displaySource(source, cwd),
    link: pathToFileURL(source).href,
    matchCount: matches.length,
    lines: resultLines,
  };
}

function isSearchResultFile(value: unknown): value is SearchResultFile {
  if (
    !isRecord(value) ||
    typeof value.path !== "string" ||
    typeof value.link !== "string" ||
    !isCount(value.matchCount) ||
    !Array.isArray(value.lines) ||
    !value.lines.every(isSearchResultLine)
  ) {
    return false;
  }

  const lines = value.lines as readonly SearchResultLine[];
  const groups = value.groups;
  const logicalMatchIds = new Set(lines.flatMap((line) => line.logicalMatchIds ?? []));
  return (
    (groups === undefined ||
      (Array.isArray(groups) &&
        groups.every(
          (group) => isRecord(group) && typeof group.text === "string" && isCount(group.matchCount),
        ))) &&
    (value.uniqueLineCount === undefined || isCount(value.uniqueLineCount)) &&
    (lines.length === 0 ||
      (logicalMatchIds.size > 0
        ? logicalMatchIds.size === value.matchCount
        : value.matchCount === lines.reduce((count, line) => count + line.matchCount, 0)))
  );
}

function isSearchResultLine(value: unknown): value is SearchResultLine {
  return (
    isRecord(value) &&
    Number.isSafeInteger(value.lineNumber) &&
    (value.lineNumber as number) >= 1 &&
    typeof value.text === "string" &&
    isCount(value.matchCount) &&
    Array.isArray(value.ranges) &&
    value.ranges.length === value.matchCount &&
    (value.logicalMatchIds === undefined ||
      (Array.isArray(value.logicalMatchIds) &&
        value.logicalMatchIds.every((id) => typeof id === "string"))) &&
    value.ranges.every((range) => isSearchResultRange(range, value.text as string))
  );
}

function isSearchResultRange(value: unknown, text: string): value is SearchResultRange {
  return (
    isRecord(value) &&
    Number.isSafeInteger(value.from) &&
    Number.isSafeInteger(value.to) &&
    (value.from as number) >= 0 &&
    (value.to as number) > (value.from as number) &&
    (value.to as number) <= text.length
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** A matched source as a result shows it: relative to the search's cwd when it is inside it. */
export function displaySource(source: string, cwd: string): string {
  if (source.includes("://")) return source;
  const relative = path.relative(cwd, source);
  // oxlint-disable-next-line repo/no-parent-paths -- defensive check against traversal, not a traversal
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative)
    ? relative
    : source;
}

export function describePathReport({ path: source, error }: PathReport, cwd: string): string {
  return `${displaySource(source, cwd)}: ${error}`;
}

/**
 * Summarize in one line the paths a search could not read, so they never replace its results.
 * Every requested path is named; of the paths found while searching, only the first.
 */
export function unreadableNotice(unreadable: UnreadablePaths, cwd: string): string {
  const paths = unreadable.count === 1 ? "1 path" : `${unreadable.count} paths`;
  const others = (unreadable.requested ?? []).filter((report) => report !== unreadable.first);
  const also =
    others.length === 0
      ? ""
      : `. Also: ${others.map((report) => describePathReport(report, cwd)).join("; ")}`;
  return `Search notice: could not read ${paths}, so matches in them are missing. First: ${describePathReport(unreadable.first, cwd)}${also}`;
}
