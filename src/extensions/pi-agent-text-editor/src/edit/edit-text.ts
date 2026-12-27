import { diffLines } from "diff";

import type { TextEditPlanChange } from "#src/api/edit-pipeline.ts";

const BOM = "\uFEFF";

/** How a file stores text that a script sees without a BOM and with `\n` line endings. */
export interface TextConvention {
  /** The text for the script. */
  open(stored: string): string;
  /** The text for the file. */
  save(text: string): string;
}

/** A file that mixes line endings keeps them visible: hiding them would lose which line has which. */
export function textConvention(stored: string): TextConvention {
  const bom = stored.startsWith(BOM) ? BOM : "";
  const crlf = /\r\n/u.test(stored) && !/(?<!\r)\n|\r(?!\n)/u.test(stored);
  return {
    open: (text) => (crlf ? text.replaceAll("\r\n", "\n") : text).slice(bom.length),
    save: (text) => bom + (crlf ? text.replaceAll(/\r?\n/gu, "\r\n") : text),
  };
}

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
