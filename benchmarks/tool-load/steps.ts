import {
  DETACHED_COUNT,
  detachedEnd,
  detachedMarker,
  detachedName,
  extraEnd,
  extraMarker,
  unitEnd,
  unitName,
  unitStepLine,
  type LanguageSpec,
} from "./languages.ts";
import { CYCLE_END_SUFFIX } from "./probe-extension.ts";

/** One Codemode script and the check of its output. */
export interface Step {
  readonly id: string;
  readonly cycle: number;
  readonly script: string;
  /** Returns a problem description, or undefined when the output is as expected. */
  check(output: string): string | undefined;
}

export interface AgentFiles {
  readonly agent: string;
  /** Main source file, relative to the project root. */
  readonly file: string;
  /** Scratch file in the same project. */
  readonly scratch: string;
  readonly unitCount: number;
  readonly sizeBytes: number;
  /** Other agents editing the same file at the same time. */
  readonly sharedWith: number;
}

/**
 * How long a wrong line stays in the file. The errors of an edit come some seconds after it, so a
 * line that disappears at once would never be reported.
 */
const ERROR_WAIT_SECONDS = 12;

/** The step that only waits, so its time says nothing about the functions. */
export const WAIT_STEP = "wait-for-errors";

/** Builds the deterministic step sequence of one agent. */
export function buildSteps(spec: LanguageSpec, files: AgentFiles, cycles: number): Step[] {
  const steps: Step[] = [];
  for (let cycle = 1; cycle <= cycles; cycle += 1) {
    steps.push(...cycleSteps(spec, files, cycle));
  }
  return steps;
}

function cycleSteps(spec: LanguageSpec, files: AgentFiles, cycle: number): Step[] {
  const { agent, file, scratch } = files;
  const agentNumber = Number.parseInt(agent.replace(/\D/g, ""), 10) || 0;
  const unit = 1 + ((cycle * 7919 + agentNumber * 131) % (files.unitCount - 48));
  const insertAfter = unit + 10;
  const detached = (cycle + agentNumber) % DETACHED_COUNT;
  const copied = (detached + 1) % DETACHED_COUNT;
  const name = unitName(agent, unit);
  const stepLine = unitStepLine(agent, unit);
  const batchLine = unitStepLine(agent, unit + 30);
  const broken = spec.brokenLine(agent, cycle);
  const extra = spec.extraFunction(agent, cycle).trimEnd();
  // The part of a text from one marker line up to the end of another.
  const helpers = `const file = ${json(file)}, scratch = ${json(scratch)};
const part = (text, from, to) => text.slice(text.indexOf(from), text.indexOf(to) + to.length + 1);
`;
  const step = (label: string, script: string, ...expected: string[]): Step => ({
    id: `c${cycle}-${label}`,
    cycle,
    script: helpers + script,
    check: (output) => expectAll(output, expected),
  });
  const moved = [detachedMarker(spec, agent, detached), detachedEnd(spec, agent, detached)];

  return [
    step(
      "read",
      `text((await read(file)).split("\\n").filter((line) => line.includes(${json(name)})).join("\\n"));`,
      name,
    ),
    step(
      "search-project",
      `text((await bash("grep -rnF --include='*.${spec.extension}' ${json(stepLine).slice(1, -1).replace(/^|$/g, "'")} src")).output);`,
      file,
      stepLine,
    ),
    step(
      "edit-line",
      `await edit(file, (text) => text.replace(${json(stepLine)}, (line) => line + " + ${cycle}"));
text((await read(file)).includes(${json(`${stepLine} + ${cycle}`)}));`,
      "true",
    ),
    step(
      "insert",
      `await edit(file, (text) => text
  .replace(${json(unitEnd(spec, agent, insertAfter))}, (line) => line + "\\n" + ${json(extra)})
  .replace(${json(unitEnd(spec, agent, insertAfter + 1))}, (line) => line + "\\n" + ${json(broken)}));
const saved = await read(file);
text(saved.includes(${json(extraMarker(spec, agent, cycle))}) && saved.includes(${json(broken)}));`,
      "true",
    ),
    step(WAIT_STEP, `await bash("sleep ${ERROR_WAIT_SECONDS}"); text("waited");`, "waited"),
    step(
      "remove",
      `await edit(file, (text) => text
  .replace(${json(`${broken}\n`)}, "")
  .replace(part(text, ${json(extraMarker(spec, agent, cycle))}, ${json(extraEnd(spec, agent, cycle))}), ""));
text((await read(file)).includes(${json(broken)}));`,
      "false",
    ),
    step(
      "move-out",
      `await write(scratch, ${json(`${spec.scratchHeader(agent, cycle)}\n`)});
const moved = part(await read(file), ${moved.map(json).join(", ")});
await edit(scratch, (text) => text + moved);
await edit(file, (text) => text.replace(moved, ""));
text((await read(scratch)).includes(${json(detachedName(agent, detached))}));`,
      "true",
    ),
    step(
      "move-back",
      `const moved = part(await read(scratch), ${moved.map(json).join(", ")});
await edit(file, (text) => text + moved);
await edit(scratch, (text) => text.replace(moved, ""));
const source = await read(file);
await edit(scratch, (text) => text + part(source, ${json(detachedMarker(spec, agent, copied))}, ${json(detachedEnd(spec, agent, copied))}));
text((await read(scratch)).includes(${json(detachedName(agent, copied))}));`,
      "true",
    ),
    step(
      "symbols",
      `const symbols = await lsp("textDocument/documentSymbol", { textDocument: { uri: file } });
text(symbols.map((symbol) => symbol.name).join("\\n"));`,
      name,
    ),
    step(
      `batch${CYCLE_END_SUFFIX}`,
      `await edit(file, (text) => text.replace(${json(batchLine)}, (line) => line + " + ${cycle}"));
const [source, status] = await Promise.all([read(file), bash("wc -l " + file)]);
const left = source.split("\\n").filter((line) => /(?:extra|broken)_${agent}_/i.test(line));
text(JSON.stringify({ edited: source.includes(${json(`${batchLine} + ${cycle}`)}), left, exit: status.exit_code }));`,
      '"edited":true,"left":[]',
    ),
  ];
}

const json = (value: string): string => JSON.stringify(value);

function expectAll(output: string, needles: readonly string[]): string | undefined {
  const missing = needles.filter((needle) => !output.includes(needle));
  return missing.length === 0
    ? undefined
    : `missing ${missing.map((needle) => JSON.stringify(needle)).join(", ")}`;
}
