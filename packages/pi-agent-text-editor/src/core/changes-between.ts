import { diffLines } from "diff";

/** One changed line group: its place in the old text (A) and in the new text (B). */
export interface AppliedTextChange {
  readonly editIndex: number;
  readonly fromA: number;
  readonly toA: number;
  readonly fromB: number;
  readonly toB: number;
  readonly removedText: string;
  readonly insertedText: string;
}

/** The changed line groups between two texts, in their order. */
export function changesBetween(before: string, after: string): AppliedTextChange[] {
  const changes: AppliedTextChange[] = [];
  let fromA = 0;
  let fromB = 0;
  let removedText = "";
  let insertedText = "";
  const close = () => {
    const toA = fromA + removedText.length;
    const toB = fromB + insertedText.length;
    if (toA > fromA || toB > fromB)
      changes.push({
        editIndex: changes.length,
        fromA,
        toA,
        fromB,
        toB,
        removedText,
        insertedText,
      });
    fromA = toA;
    fromB = toB;
    removedText = "";
    insertedText = "";
  };
  for (const { added, removed, value } of diffLines(before, after)) {
    if (added) insertedText += value;
    else if (removed) removedText += value;
    else {
      close();
      fromA += value.length;
      fromB += value.length;
    }
  }
  close();
  return changes;
}
