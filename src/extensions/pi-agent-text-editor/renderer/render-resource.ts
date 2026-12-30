import type { MutationDiffStatus } from "pi-agent-text-editor/api/mutation-result";

import type { DiffModel } from "./diff-model.ts";

/** The diff of one saved file. */
export interface MutationRenderResource {
  readonly path: string;
  readonly model: DiffModel;
  readonly diffStatuses?: readonly MutationDiffStatus[];
}
