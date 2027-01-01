import { parseArgs, type ParseArgsOptionsConfig } from "node:util";

/** One word of the command. A quoted word is never an operator of a shell. */
interface Word {
  text: string;
  quoted: boolean;
}

const HELP = [
  "send-keys -t SESSION 'text' Enter    Types text and keys, such as C-c, Escape or Up. -l types each word as text.",
  "capture-pane -p -t SESSION           Returns the screen. -S - returns all output, -S -200 also the 200 lines above the screen.",
  "wait-for-text -t SESSION TEXT        Waits for the exact text in the new output and returns the new output. -E takes a regular expression.",
  "wake-on-text -t SESSION TEXT         Returns at once. Each new line with the exact text gives you a message later, while the command runs. -E takes a regular expression. A new text replaces the old one, and no TEXT ends the messages.",
  "wait-for-silence -t SESSION SECONDS  Waits until the output stops for this time and returns the new output.",
  "wait-for-exit -t SESSION             Waits until the command ends and returns its exit code.",
  "kill-session -t SESSION              Stops the command.",
  "list-sessions                        Lists the sessions.",
  "help                                 Shows these commands.",
];
export const TMUX_HELP = [
  ...HELP,
  "New output starts at the last send-keys, or after the last text that wait-for-text found. A wait ends after 60 seconds. -T SECONDS changes that.",
].join("\n");

export type TmuxCommand =
  | {
      readonly name: "send-keys";
      readonly target?: string;
      readonly keys: readonly string[];
      readonly literal: boolean;
    }
  | { readonly name: "capture-pane"; readonly target?: string; readonly above: number }
  | {
      readonly name: "wait-for-text";
      readonly target?: string;
      readonly text: string;
      readonly pattern: RegExp;
      readonly regex: boolean;
      readonly limitMs: number;
    }
  | {
      readonly name: "wake-on-text";
      readonly target?: string;
      /** Without it, the messages end. */
      readonly wanted?: { readonly text: string; readonly pattern: RegExp };
    }
  | {
      readonly name: "wait-for-silence";
      readonly target?: string;
      readonly silenceMs: number;
      readonly limitMs: number;
    }
  | { readonly name: "wait-for-exit"; readonly target?: string; readonly limitMs: number }
  | { readonly name: "kill-session"; readonly target?: string }
  | { readonly name: "list-sessions" }
  | { readonly name: "help" };

const target = { t: { type: "string", short: "t" } } as const;
const limit = { T: { type: "string", short: "T" } } as const;

/** Reads one command of tmux, or explains why it is not one. */
export function parseTmuxCommand(command: string): TmuxCommand {
  const words = splitWords(command);
  if (words[0] === "tmux") words.shift();
  const [name = "", ...rest] = words;
  switch (name) {
    case "send-keys": {
      const { values, positionals } = options(name, untilKeys(rest), {
        ...target,
        l: { type: "boolean", short: "l" },
      });
      if (positionals.length === 0) throw usage(name, "The text or the keys are missing.");
      return { name, ...at(values.t), keys: positionals, literal: values.l === true };
    }
    case "capture-pane": {
      const { values, positionals } = options(name, joinNegative(rest), {
        ...target,
        p: { type: "boolean", short: "p" },
        J: { type: "boolean", short: "J" },
        S: { type: "string", short: "S" },
      });
      if (positionals.length > 0) throw usage(name, `It does not take ${positionals.join(" ")}.`);
      return { name, ...at(values.t), above: linesAbove(values.S) };
    }
    case "wait-for-text": {
      const { values, positionals } = options(name, rest, {
        ...target,
        ...limit,
        E: { type: "boolean", short: "E" },
      });
      const text = positionals.join(" ");
      if (text === "") throw usage(name, "The text is missing.");
      const regex = values.E === true;
      return {
        name,
        ...at(values.t),
        text,
        regex,
        pattern: patternOf(text, regex),
        limitMs: limitMs(name, values.T),
      };
    }
    case "wake-on-text": {
      const { values, positionals } = options(name, rest, {
        ...target,
        E: { type: "boolean", short: "E" },
      });
      if (positionals.length === 0) return { name, ...at(values.t) };
      const text = positionals.join(" ");
      if (text === "") throw usage(name, "The text is empty.");
      return {
        name,
        ...at(values.t),
        wanted: { text, pattern: patternOf(text, values.E === true) },
      };
    }
    case "wait-for-silence": {
      const { values, positionals } = options(name, rest, { ...target, ...limit });
      if (positionals.length !== 1) throw usage(name, "It needs the number of seconds.");
      const silenceMs = seconds(name, positionals[0]);
      const limitTime = limitMs(name, values.T);
      // Models that know sleep() of a language write milliseconds here.
      if (silenceMs >= limitTime)
        throw usage(
          name,
          `${silenceMs / 1_000} seconds of silence cannot fit into the limit of ${limitTime / 1_000} seconds. The time is in seconds, not in milliseconds. -T sets a longer limit.`,
        );
      return { name, ...at(values.t), silenceMs, limitMs: limitTime };
    }
    case "wait-for-exit": {
      const { values, positionals } = options(name, rest, { ...target, ...limit });
      if (positionals.length > 0) throw usage(name, "It takes no text.");
      return { name, ...at(values.t), limitMs: limitMs(name, values.T) };
    }
    case "kill-session": {
      return { name, ...at(options(name, rest, target).values.t) };
    }
    case "list-sessions":
    case "help": {
      return { name };
    }
    default: {
      throw new Error(
        name === ""
          ? `The command is empty. Available commands:\n${TMUX_HELP}`
          : `There is no command ${name} here. bash starts all sessions. Available commands:\n${TMUX_HELP}`,
      );
    }
  }
}

/** Divides the command into words as a shell does. Nothing is expanded. */
export function splitWords(command: string): string[] {
  const words: Word[] = [];
  let word: Word | undefined;
  let quote: { readonly char: string; readonly at: number } | undefined;
  const add = (text: string, quoted = false): void => {
    word ??= { text: "", quoted: false };
    word.text += text;
    word.quoted ||= quoted;
  };
  const end = (): void => {
    if (word !== undefined) words.push(word);
    word = undefined;
  };
  const source = command.trim();
  for (let index = 0; index < source.length; index += 1) {
    const char = source.charAt(index);
    const next = source.charAt(index + 1);
    if (quote !== undefined) {
      if (char === quote.char) quote = undefined;
      else if (char === "\\" && quote.char === '"' && /["\\$`]/u.test(next)) {
        add(next, true);
        index += 1;
      } else add(char, true);
    } else if (char === "'" || char === '"') {
      quote = { char, at: index };
      add("", true);
    } else if (char === "\\" && next !== "") {
      add(next, true);
      index += 1;
    } else if (char === "\n" || char === ";" || char === "|") {
      end();
      words.push({ text: char, quoted: false });
    } else if (/\s/u.test(char)) end();
    else add(char);
  }
  if (quote !== undefined)
    throw new Error(
      `The quote ${quote.char} before ${JSON.stringify(source.slice(quote.at + 1, quote.at + 21))} is not closed.`,
    );
  end();
  const operator = words.find(
    ({ text, quoted }) => !quoted && ["\n", ";", "|", "&", "&&"].includes(text),
  );
  if (operator !== undefined)
    throw new Error(
      `One call runs one tmux command, and no shell reads it. Put ${operator.text === "\n" ? "text with a line break" : operator.text} in quotes if it is a part of the text. Otherwise make one call for each command.`,
    );
  return words.map(({ text }) => text);
}

function options<const T extends ParseArgsOptionsConfig>(name: string, args: string[], config: T) {
  try {
    return parseArgs({ args, options: config, allowPositionals: true, strict: true });
  } catch (error) {
    throw usage(
      name,
      error instanceof Error ? (error.message.split(". ")[0] ?? "") : String(error),
    );
  }
}

/** The keys start at the first word that is not an option, and can look like options. */
function untilKeys(args: string[]): string[] {
  const first = args.findIndex(
    (arg, index) => !/^-[lt]./u.test(`${arg} `) && args[index - 1] !== "-t",
  );
  return first < 0 || args[first] === "--"
    ? args
    : [...args.slice(0, first), "--", ...args.slice(first)];
}

/** `-S -200` is a value for tmux and an option for `parseArgs`. */
function joinNegative(args: string[]): string[] {
  return args.flatMap((arg, index) =>
    args[index - 1] === "-S" ? [] : arg === "-S" ? [`-S${args[index + 1] ?? ""}`] : [arg],
  );
}

function patternOf(text: string, regex: boolean): RegExp {
  return regex ? new RegExp(text, "m") : exactly(text);
}

/** The text itself as a pattern. A line of the screen can lose the spaces at its end. */
function exactly(text: string): RegExp {
  return new RegExp((text.trimEnd() || text).replaceAll(/[$()*+.?[\\\]^{|}]/gu, "\\$&"), "u");
}

function linesAbove(start: string | undefined): number {
  if (start === undefined || start === "0") return 0;
  if (start === "-") return Infinity;
  if (!/^-\d+$/u.test(start)) throw usage("capture-pane", "-S takes - or a number such as -200.");
  return -Number(start);
}

/** A session is one pane here, so the window and the pane of an address of tmux say nothing. */
function at(address: string | undefined): { readonly target?: string } {
  return address === undefined ? {} : { target: address.replace(/:[\d.]*$/u, "") };
}

function limitMs(name: string, value: string | undefined): number {
  return value === undefined ? 60_000 : seconds(name, value);
}

function seconds(name: string, value = ""): number {
  const number = Number(value.replace(/s$/u, ""));
  if (value === "" || !(number > 0 && number <= 86_400))
    throw usage(name, `${JSON.stringify(value)} is not a number of seconds from 0 to 86400.`);
  return number * 1_000;
}

function usage(name: string, problem: string): Error {
  const line = HELP.find((entry) => entry.startsWith(`${name} `)) ?? "";
  return new Error(`${name}: ${problem}\n${line}`);
}
