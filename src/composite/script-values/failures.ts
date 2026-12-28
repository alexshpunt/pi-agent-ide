/** One IDE call that failed inside a Codemode script. */
export interface IdeCallFailure {
  readonly tool: string;
  /** The source the call named, as its call title shows it. */
  readonly source?: string;
  /** The readable error text a direct call shows, including its recovery steps and anchors. */
  readonly reason: string;
  /** Files the call changed before it failed. */
  readonly changed?: readonly string[];
  /** Files the call may have changed. */
  readonly unknown?: readonly string[];
}

/** An IDE call a script made: its tool and the source it named. */
export interface IdeCall {
  readonly id: string;
  readonly tool: string;
  readonly source?: string;
}

/** Counts the IDE calls of each Codemode script and keeps the ones that failed. */
export class CodemodeCallLedger {
  readonly #scripts = new Map<
    string,
    { calls: Map<string, IdeCall>; failures: Map<string, IdeCallFailure> }
  >();

  record(script: string, call: IdeCall, failure?: Omit<IdeCallFailure, "tool" | "source">): void {
    const entry = this.#scripts.get(script) ?? { calls: new Map(), failures: new Map() };
    entry.calls.set(call.id, call);
    if (failure !== undefined) entry.failures.set(call.id, { ...identity(call), ...failure });
    this.#scripts.set(script, entry);
  }

  /** Update a recorded failure after later result hooks have changed its visible reason. */
  updateReason(script: string, call: string, reason: string): void {
    const failures = this.#scripts.get(script)?.failures;
    const failure = failures?.get(call);
    if (failure !== undefined) failures?.set(call, { ...failure, reason });
  }

  /** Remove the script's record. Returns its failure block, or `undefined` when no call failed. */
  take(script: string): string | undefined {
    const entry = this.#scripts.get(script);
    this.#scripts.delete(script);
    return entry === undefined || entry.failures.size === 0
      ? undefined
      : formatFailures(
          entry.calls.size,
          // In the order the calls returned.
          [...entry.calls.keys()].flatMap((id) => entry.failures.get(id) ?? []),
        );
  }

  clear(): void {
    this.#scripts.clear();
  }
}

function identity(call: IdeCall): Pick<IdeCallFailure, "tool" | "source"> {
  return { tool: call.tool, ...(call.source === undefined ? {} : { source: call.source }) };
}

/** The block that ends a Codemode result: every failed IDE call with what a direct call shows. */
export function formatFailures(calls: number, failures: readonly IdeCallFailure[]): string {
  const lines = [`${failures.length} of ${calls} IDE call${calls === 1 ? "" : "s"} failed:`];
  for (const failure of failures) {
    lines.push(`- ${failure.tool}${failure.source === undefined ? "" : ` ${failure.source}`}`);
    const effects = [
      ...(failure.changed?.length ? [`Changed: ${failure.changed.join(", ")}.`] : []),
      ...(failure.unknown?.length ? [`Effect unknown: ${failure.unknown.join(", ")}.`] : []),
    ];
    if (effects.length > 0)
      lines.push(`  ${effects.join(" ")} Do not repeat this edit blindly; Read the files first.`);
    for (const line of failure.reason.split("\n")) lines.push(line === "" ? "" : `  ${line}`);
  }
  return lines.join("\n");
}

/**
 * Files an edit changed or may have changed, from its validated `{ data: { files } }` receipt.
 * `display` shows a source as the block names it, for example relative to the workspace.
 */
export function fileEffects(
  outcome: unknown,
  display: (source: string) => string = (source) => source,
): Pick<IdeCallFailure, "changed" | "unknown"> {
  const data = record(outcome) ? outcome.data : undefined;
  const files: unknown[] = record(data) && Array.isArray(data.files) ? data.files : [];
  const sources = (effect: string) =>
    files.flatMap((file) =>
      record(file) && file.effect === effect && typeof file.source === "string"
        ? [display(file.source)]
        : [],
    );
  const changed = sources("applied");
  const unknown = sources("unknown");
  return {
    ...(changed.length > 0 && { changed }),
    ...(unknown.length > 0 && { unknown }),
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
