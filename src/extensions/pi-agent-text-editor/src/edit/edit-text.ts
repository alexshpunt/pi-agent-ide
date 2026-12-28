import { diffLines } from "diff";

import type { TextEditPlanChange } from "#src/api/edit-pipeline.ts";

/** The changed line groups between two texts, as ranges in `before`. */
export function textChangesBetween(before: string, after: string): TextEditPlanChange[] {
  const changes: { from: number; to: number; insert: string }[] = [];
  let offset = 0;
  let open: { from: number; to: number; insert: string } | undefined;
  for (const part of diffLines(before, after)) {
    if (!part.added && !part.removed) {
      offset += part.value.length;
      open = undefined;
      continue;
    }
    if (open === undefined) {
      open = { from: offset, to: offset, insert: "" };
      changes.push(open);
    }
    if (part.added) open.insert += part.value;
    else {
      offset += part.value.length;
      open.to = offset;
    }
  }
  return changes;
}
