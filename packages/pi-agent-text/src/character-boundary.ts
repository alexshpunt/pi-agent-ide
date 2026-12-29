/**
 * The nearest offset at or before `offset` where a text can be cut. An emoji takes two UTF-16 units, and a cut between
 * them leaves a half that strict JSON readers of a stored session refuse. Use it for each cut at a computed offset.
 */
export function characterBoundary(text: string, offset: number): number {
  const insideCharacter = (text.codePointAt(offset - 1) ?? 0) > 0xffff;
  return insideCharacter ? offset - 1 : offset;
}
