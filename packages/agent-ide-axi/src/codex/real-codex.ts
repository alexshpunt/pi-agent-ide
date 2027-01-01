import { Type } from "typebox";
import { Value } from "typebox/value";

/** The command that starts Codex, as a JSON array. */
const COMMAND_VARIABLE = "CODEMODE_CODEX";
/** The programs around Codex start this program with them, and its scripts must not do the same. */
const OWN_VARIABLES = [COMMAND_VARIABLE, "CODEX_PATH", "CODEX_CONFIG"];

/** The command of the real Codex. */
export function codexCommand(): readonly [string, ...string[]] {
  const text = process.env[COMMAND_VARIABLE];
  if (text === undefined || text === "") return ["codex"];
  const [program, ...args] = Value.Parse(Type.Array(Type.String()), JSON.parse(text));
  if (program === undefined) throw new Error(`${COMMAND_VARIABLE} has no program.`);
  return [program, ...args];
}

/** Hides from Codex and from its scripts who started this program. */
export function forgetStarter(): void {
  for (const name of OWN_VARIABLES) delete process.env[name];
}
