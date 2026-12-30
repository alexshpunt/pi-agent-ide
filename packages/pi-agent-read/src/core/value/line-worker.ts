import type { MessagePort } from "node:worker_threads";
import type * as Vm from "node:vm";

export interface LineWorkerInput {
  readonly filter?: string;
  readonly map?: string;
  /** Characters of JSON that a script can take. */
  readonly maxResult: number;
}

/** The worker asks for bytes with `next` and ends with one of the other messages. */
export type LineWorkerMessage =
  | { readonly next: true }
  | { readonly json: string }
  | { readonly tooLarge: true }
  /** The functions need the sandbox, for example for a variable of the script. */
  | { readonly refused: string };

/**
 * Goes through the lines of a stream of bytes. Its source text runs in a worker thread, so it must
 * stay self-contained: it may not use anything declared outside its own body.
 */
export function goThroughLines(port: MessagePort, vm: typeof Vm, input: LineWorkerInput): void {
  // An empty context has only the language itself, as a script has without its own variables.
  const context = vm.createContext({});
  const send = (message: LineWorkerMessage): void => port.postMessage(message);
  const finish = (message: LineWorkerMessage): void => {
    send(message);
    port.close();
  };
  type Callback = (line: string, index: number) => unknown;
  const compile = (source: string | undefined): Callback | undefined => {
    if (source === undefined) return undefined;
    try {
      return vm.runInContext(`(${source}\n)`, context) as Callback;
    } catch {
      // A method such as `{ filter(line) { ... } }` is no expression.
      return vm.runInContext(`Object.values({${source}\n})[0]`, context) as Callback;
    }
  };
  /** Created inside the context: a call from one context into another takes much longer. */
  const createLoop = (filter: Callback | undefined, map: Callback | undefined, max: number) => {
    /** Whether JSON keeps the value as it is. */
    const isPlain = (value: unknown): boolean => {
      if (value === null || typeof value === "string" || typeof value === "boolean") return true;
      if (typeof value === "number") return Number.isFinite(value);
      if (typeof value !== "object") return false;
      if (Array.isArray(value)) return value.every(isPlain);
      const prototype: unknown = Object.getPrototypeOf(value);
      return (
        (prototype === null || Object.getPrototypeOf(prototype) === null) &&
        Object.values(value).every(isPlain)
      );
    };
    const results: unknown[] = [];
    let size = 0;
    let index = 0;
    return {
      /** Goes through more lines. False when the results are too large. */
      accept(lines: readonly string[]): boolean {
        for (const ended of lines) {
          const line = ended.endsWith("\r") ? ended.slice(0, -1) : ended;
          const position = index;
          index += 1;
          const selected = filter === undefined || filter(line, position);
          if (!selected) continue;
          // A promise is truthy, so an async filter would select every line.
          if (typeof selected === "object" && "then" in selected) throw new Error("async filter");
          const result = map === undefined ? line : map(line, position);
          if (!isPlain(result)) throw new Error("the result is no plain value");
          results.push(result);
          size += typeof result === "string" ? result.length : JSON.stringify(result).length;
          if (size > max) return false;
        }
        return true;
      },
      json: () => JSON.stringify(results),
    };
  };

  try {
    const create = vm.runInContext(`(${createLoop.toString()})`, context) as typeof createLoop;
    const loop = create(compile(input.filter), compile(input.map), input.maxResult);
    const decoder = new TextDecoder();
    let rest = "";
    port.on("message", (bytes: Uint8Array | null) => {
      try {
        const lines = (
          rest + (bytes === null ? decoder.decode() : decoder.decode(bytes, { stream: true }))
        ).split("\n");
        rest = lines.pop() ?? "";
        if (bytes === null && rest !== "") lines.push(rest);
        if (!loop.accept(lines)) {
          finish({ tooLarge: true });
          return;
        }
        if (bytes === null) finish({ json: loop.json() });
        else send({ next: true });
      } catch (error) {
        finish({ refused: String((error as Error | undefined)?.message ?? error) });
      }
    });
    send({ next: true });
  } catch (error) {
    finish({ refused: String((error as Error | undefined)?.message ?? error) });
  }
}
