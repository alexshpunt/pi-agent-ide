import {
  type FileMutationBatchResult,
  FileMutationResult,
} from "pi-agent-text-editor/api/mutation-result";

import { createDiffModel } from "./diff-model.ts";
import type { PersistedMutationDetails } from "./persisted-result.ts";
import type { MutationRenderResource } from "./render-resource.ts";

/** The diffs of a fresh result, or the ones that the history keeps. */
export function mutationResources(
  details: FileMutationBatchResult | PersistedMutationDetails | undefined,
): readonly MutationRenderResource[] {
  if (details === undefined) return [];
  if ("mutationRender" in details && details.mutationRender !== undefined)
    return details.mutationRender;
  return (details.results ?? []).flatMap((value) => {
    const { ok, path, afterContent, beforeContentMap, data } = FileMutationResult.ensure(value);
    if (!ok || path === undefined || afterContent === undefined) return [];
    const ranges = data.rawChanges?.map(({ fromB, toB }) => ({ from: fromB, to: toB })) ?? [];
    return [
      {
        path,
        model: createDiffModel(beforeContentMap?.[path] ?? "", afterContent, ranges),
        ...(data.diffStatuses && { diffStatuses: data.diffStatuses }),
      },
    ];
  });
}
