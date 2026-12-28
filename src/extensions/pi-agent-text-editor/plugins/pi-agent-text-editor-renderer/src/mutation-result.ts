import type { MutationDetails } from "pi-agent-text-editor/api/mutation-result";

import { createDiffModel } from "./diff-model.ts";
import type { PersistedMutationDetails } from "./persisted-result.ts";
import type { MutationRenderResource } from "./render-resource.ts";

/** The diffs of a fresh result, or the ones that the history keeps. */
export function mutationResources(
  details: MutationDetails | PersistedMutationDetails | undefined,
): readonly MutationRenderResource[] {
  if (details === undefined) return [];
  if ("mutationRender" in details) return details.mutationRender;
  return (details.results ?? []).map(({ path, before, after, changes, diffStatuses }) => ({
    path,
    model: createDiffModel(
      before,
      after,
      changes.map(({ fromB, toB }) => ({ from: fromB, to: toB })),
    ),
    ...(diffStatuses.length > 0 && { diffStatuses }),
  }));
}
