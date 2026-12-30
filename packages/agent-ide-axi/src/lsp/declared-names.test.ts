import { expect, test } from "vitest";
import { declaredNames } from "./declared-names.ts";

const { signal } = new AbortController();
const names = async (file: string, text: string) => [...(await declaredNames(file, text, signal))];

test("a text declares its own names and the members of its types, but not what it uses", async () => {
  const text = `import { used } from "./used.ts";
export {
  passed,
  inner as renamed,
} from "./passed.ts";
export interface Tax { rate: string }
export function total(price: number): string { const inner = used(price); return inner; }
`;
  expect((await names("/project/price.ts", text)).sort()).toEqual([
    "Tax",
    "passed",
    "rate",
    "renamed",
    "total",
  ]);
  expect(await names("/project/price.mts", text)).toHaveLength(5);
  expect(await names("/project/price.py", "def total(price):\n    return price\n")).toEqual([
    "total",
  ]);
});

test("a language without an outline declares no names", async () => {
  expect(await names("/project/notes.unknown", "total = 1")).toEqual([]);
});
