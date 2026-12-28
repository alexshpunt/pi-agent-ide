import { ResourceError, withProviderReason } from "pi-agent-resource";
import { textConvention } from "pi-agent-text";

import {
  type FileMutationData,
  FileMutationResult,
  type MutationFormatting,
} from "#src/api/mutation-result.ts";
import { isDiffStatusContribution, isFormattingContribution } from "#src/api/post-edit.ts";
import { changesBetween } from "#src/core/changes-between.ts";
import type {
  SavedTextResource,
  TextResourceEditFailure,
  TextResourceSnapshot,
} from "#src/core/text-resources.ts";
import type { TextEditorCore } from "#src/core/text-editor-core.ts";
import type { ChangedText } from "./sandbox-edit.ts";
import type { SeenFiles } from "./seen-files.ts";

export type SaveOutcome =
  | { readonly saved: readonly SavedTextResource[] }
  /** The reason in a complete sentence, with what is on disk now. */
  | { readonly failed: string };

const changedMeanwhile = "The file changed while it was being edited.";
const wouldReplaceUnseen =
  "The file changed after you read it, and this call replaces all of its text. Read it again, or use edit(path, text => newText).";

/** Saves the new texts of all files or of none. It refuses when a file is no longer `before`. */
export async function saveFiles(
  core: TextEditorCore,
  seen: SeenFiles,
  files: readonly ChangedText[],
  context: { readonly cwd: string; readonly signal?: AbortSignal },
): Promise<SaveOutcome> {
  const outcome = await core.editTexts(
    files.map(({ path }) => path),
    { ...context, intent: "edit" },
    async (snapshots) => {
      const texts = new Map<string, string>();
      for (const file of files) {
        const snapshot = snapshots.get(file.path);
        const text = snapshot && newText(snapshot, file);
        const refuse = (reason: string) => ({ refused: { source: file.path, reason } });
        if (snapshot === undefined || text === undefined) return refuse(changedMeanwhile);
        // A function that ignores the text may not discard changes that the agent did not see.
        if (file.blind && (await seen.isOutdated(snapshot, context.cwd)))
          return refuse(wouldReplaceUnseen);
        texts.set(file.path, text);
      }
      return { texts };
    },
  );
  if (outcome.kind === "completed") return { saved: outcome.resources };
  return { failed: failureSentence(outcome.failure, outcome.completed) };
}

/** The script sees each text in one convention for line ends. The file keeps its own. */
function newText({ content, existed }: TextResourceSnapshot, file: ChangedText) {
  if (existed !== file.exists) return undefined;
  if (content === file.before) return file.after;
  const convention = textConvention(content);
  return convention.open(content) === file.before ? convention.save(file.after) : undefined;
}

function failureSentence(failure: TextResourceEditFailure, written: readonly string[]): string {
  const { code, message, cause, rollback, source } = failure;
  const safe = cause instanceof ResourceError ? cause : undefined;
  const reason = withProviderReason(
    safe === undefined ? message : `${safe.code}: ${source}`,
    cause,
  ).replace(/(?<![.!?])$/u, ".");
  if (written.length > 0)
    return `${reason} Written: ${written.join(", ")}. Read ${written.length > 1 ? "them" : "it"} before the next edit.`;
  if (code !== "WRITE_FAILED") return `${reason} Nothing was written.`;
  const damaged = [
    ...new Set([...(rollback?.failed ?? []), ...(rollback?.originallyMissing ?? [])]),
  ];
  if (effectOf(cause) === "unknown") damaged.unshift(source);
  return damaged.length > 0
    ? `${reason} Unknown state: ${[...new Set(damaged)].join(", ")}. Read before the next edit.`
    : `${reason} Nothing was written.`;
}

function effectOf(error: unknown): unknown {
  return error !== null && typeof error === "object" && "effect" in error
    ? error.effect
    : undefined;
}

/** What the person sees of one saved file. */
export function resultOf(resource: SavedTextResource): FileMutationResult {
  const path = resource.after.source;
  const before = resource.before.content;
  return new FileMutationResult({
    ok: true,
    path,
    files: [{ path, action: resource.existed ? "edited" : "created" }],
    operations: [{ operation: "edit", changes: 1 }],
    beforeContentMap: { [path]: before },
    rawChanges: changesBetween(before, resource.after.content),
    ...finalTextOf(resource),
  });
}

/** The text after the formatter, and what the checks reported. */
export function finalTextOf({ after, postEditContributions }: SavedTextResource): FileMutationData {
  const reported = postEditContributions.map(({ data }) => data);
  const formatting: MutationFormatting = reported.findLast(isFormattingContribution)
    ?.formatting ?? {
    status: "not-reported",
  };
  return {
    afterContent: after.content,
    afterDocument: after,
    formatting,
    diffStatuses: reported
      .filter(isDiffStatusContribution)
      .flatMap(({ diffStatuses }) => diffStatuses),
  };
}
