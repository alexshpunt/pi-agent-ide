import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Type } from "typebox";
import { Value } from "typebox/value";

const run = promisify(execFile);

const TERMINALS = Type.Object({
  terminals: Type.Array(
    Type.Object({
      address: Type.String(),
      state: Type.String(),
      parent: Type.Optional(Type.String()),
      name: Type.Optional(Type.String()),
      agent: Type.Optional(Type.String()),
    }),
  ),
});

/** The agents that the agent in `terminal` started with `circus`, one line for each. */
export async function helpersOf(terminal: string): Promise<string[]> {
  const { stdout } = await run("circus", ["ls", "--json"], { timeout: 10_000, maxBuffer: 2 ** 24 });
  return Value.Parse(TERMINALS, JSON.parse(stdout))
    .terminals.filter((item) => item.parent === terminal && item.agent !== undefined)
    .map(({ address, name, state }) =>
      ["circus agent " + address, name, state].filter(Boolean).join(" · "),
    );
}
