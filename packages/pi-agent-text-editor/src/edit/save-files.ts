import { ResourceError, withProviderReason } from "pi-agent-resource";
import { textConvention } from "pi-agent-text";

import type { MutationFormatting, SavedChange } from "#src/api/mutation-result.ts";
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

export type SaveOutcome = { readonly saved: readonly SavedTextResource[] } | FailedSave;

export interface FailedSave {
  /** The reason in a complete sentence, with what is on disk now. */
  readonly failed: string;
  /** Nothing was written. Without this certainty a second attempt could apply an edit twice. */
  readonly nothingWritten: boolean;
}

const changedMeanwhile = "The file changed while it was being edited.";
const wouldReplaceUnseen =
  "The file changed after you read it, and this call replaces all of its text. Read it again, or make the new text from the text that edit gives to your function.";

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
        // A function that ignores the text may not discard changes that the agent did not see. A
        // file that is gone has no text to lose.
        if (file.blind && file.exists && (await seen.isOutdated(snapshot, context.cwd)))
          return refuse(wouldReplaceUnseen);
        texts.set(file.path, text);
      }
      return { texts };
    },
  );
  if (outcome.kind === "completed") return { saved: outcome.resources };
  return failedSave(outcome.failure, outcome.completed);
}

/** The script sees each text in one convention for line ends. The file keeps its own. */
function newText({ content, existed }: TextResourceSnapshot, file: ChangedText) {
  if (existed !== file.exists) return undefined;
  if (content === file.before) return file.after;
  const convention = textConvention(content);
  return convention.open(content) === file.before ? convention.save(file.after) : undefined;
}

function failedSave(failure: TextResourceEditFailure, written: readonly string[]): FailedSave {
  const { code, message, cause, rollback, source } = failure;
  const safe = cause instanceof ResourceError ? cause : undefined;
  const reason = withProviderReason(
    safe === undefined ? message : `${safe.code}: ${source}`,
    cause,
  ).replace(/(?<![.!?])$/u, ".");
  const untouched = { failed: `${reason} Nothing was written.`, nothingWritten: true };
  const touched = (state: string) => ({ failed: `${reason} ${state}`, nothingWritten: false });
  if (written.length > 0)
    return touched(
      `Written: ${written.join(", ")}. Read ${written.length > 1 ? "them" : "it"} before the next edit.`,
    );
  if (code !== "WRITE_FAILED") return untouched;
  const damaged = [
    ...new Set([...(rollback?.failed ?? []), ...(rollback?.originallyMissing ?? [])]),
  ];
  if (effectOf(cause) === "unknown") damaged.unshift(source);
  return damaged.length > 0
    ? touched(`Unknown state: ${[...new Set(damaged)].join(", ")}. Read before the next edit.`)
    : untouched;
}

function effectOf(error: unknown): unknown {
  return error !== null && typeof error === "object" && "effect" in error
    ? error.effect
    : undefined;
}

/** What the person sees of one saved file. */
export function resultOf(resource: SavedTextResource): SavedChange {
  const before = resource.before.content;
  return {
    path: resource.after.source,
    created: !resource.existed,
    before,
    changes: changesBetween(before, resource.after.content),
    ...finalTextOf(resource),
  };
}

/** The text after the formatter, and what the checks reported. */
export function finalTextOf({
  after,
  postEditContributions,
}: SavedTextResource): Pick<SavedChange, "after" | "formatting" | "diffStatuses"> {
  const reported = postEditContributions.map(({ data }) => data);
  const formatting: MutationFormatting = reported.findLast(isFormattingContribution)
    ?.formatting ?? { status: "not-reported" };
  const diffStatuses = reported
    .filter(isDiffStatusContribution)
    .flatMap((contribution) => contribution.diffStatuses)
    .map((status) =>
      status.formattingStatus === undefined &&
      status.formatter !== undefined &&
      status.formatter === formatting.formatter &&
      (status.tone === "success" || status.tone === "error")
        ? { ...status, formattingStatus: formatting.status }
        : status,
    );
  return { after: after.content, formatting, diffStatuses };
}
