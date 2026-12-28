import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";

import type { FileMutationBatchResult } from "#src/api/mutation-result.ts";

export type EditRenderer = Pick<
  ToolDefinition<TSchema, FileMutationBatchResult>,
  "renderCall" | "renderResult" | "renderShell"
>;
