import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";

import type { MutationDetails } from "#src/api/mutation-result.ts";

export type EditRenderer = Pick<
  ToolDefinition<TSchema, MutationDetails>,
  "renderCall" | "renderResult" | "renderShell"
>;
