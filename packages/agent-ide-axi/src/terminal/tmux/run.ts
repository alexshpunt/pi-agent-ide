import { linesFrom, newOutputOf, type NewOutput } from "./new-output.ts";
import { parseTmuxCommand, TMUX_HELP, type TmuxCommand } from "./command.ts";
import { encodeKeys } from "./keys.ts";
import { exitCodeOf, outputOf } from "#src/terminal/shell-reply.ts";
import { formatTerminalList } from "#src/terminal/list.ts";
import { outputEnd, type OutputWatches } from "#src/terminal/output-watches.ts";
import type { TerminalSessionManager } from "#src/terminal/session-manager.ts";
import type { TerminalSession, TerminalSessionSnapshot } from "#src/terminal/types.ts";

/** A terminal can print thousands of times in a second. */
const CHECK_MS = 50;
const LAST_LINES = 20;

export interface TmuxHost {
  readonly manager: TerminalSessionManager;
  readonly watches: OutputWatches;
  /** The sessions of other Pi sessions are not listed. */
  readonly owner: () => string | undefined;
  readonly signal: AbortSignal;
}

/** Runs one command and returns what it prints. */
export async function runTmux(source: string, host: TmuxHost): Promise<string> {
  const command = parseTmuxCommand(source);
  if (command.name === "help") return TMUX_HELP;
  if (command.name === "list-sessions") return formatTerminalList(known(host));
  const session = targetSession(command.target, host);
  switch (command.name) {
    case "send-keys": {
      await sendKeys(session, encodeKeys(command.keys, command.literal), host.manager);
      return "";
    }
    case "capture-pane": {
      return await capture(session, command.above, host.manager);
    }
    case "kill-session": {
      session.completionDelivered = true;
      host.watches.stop(session);
      await host.manager.stop(session.source);
      return "";
    }
    case "wait-for-exit": {
      await until(session, command.limitMs, host, () => undefined);
      return String(exitCode(session, host.manager));
    }
    case "wait-for-silence": {
      return await waitForSilence(session, command, host);
    }
    case "wake-on-text": {
      return wakeOnText(session, command.wanted, host);
    }
    case "wait-for-text": {
      return await waitForText(session, command, host);
    }
  }
}

async function sendKeys(
  session: TerminalSession,
  input: string,
  manager: TerminalSessionManager,
): Promise<void> {
  if (!isRunning(session)) throw new Error(`The command of session ${session.source} ended.`);
  await session.screenReady;
  newOutputOf(session).sent(input);
  session.knownOutputEnd = outputEnd(session);
  await manager.write(session.source, input);
}

async function capture(
  session: TerminalSession,
  above: number,
  manager: TerminalSessionManager,
): Promise<string> {
  manager.markInspected(session.source);
  if (above === 0) return await screenText(session);
  const output = await outputOf(session.fullOutputPath, "-S -200 returns a part of it.");
  if (typeof output !== "string") throw new Error(output.failed);
  if (above === Infinity) return output;
  return output
    .trimEnd()
    .split("\n")
    .slice(-(above + session.rows))
    .join("\n");
}

async function screenText(session: TerminalSession): Promise<string> {
  await session.screenReady;
  const { active } = session.screen.buffer;
  return linesFrom(active, active.baseY, active.length)
    .map((line) => line.trimEnd())
    .join("\n")
    .trimEnd();
}

function wakeOnText(
  session: TerminalSession,
  wanted: Extract<TmuxCommand, { name: "wake-on-text" }>["wanted"],
  { manager, watches }: TmuxHost,
): string {
  if (wanted === undefined) {
    watches.stop(session);
    return `Session ${session.source} gives no more messages about its output.`;
  }
  if (!isRunning(session))
    throw new Error(
      `The command of session ${session.source} ended with exit code ${exitCode(session, manager)}. capture-pane -S - returns its output.`,
    );
  const isPartGone = session.outputStart > (session.knownOutputEnd ?? 0);
  watches.start(session, wanted.text, wanted.pattern);
  const gone = isPartGone
    ? " The first part of the output is not checked, because it is too long. capture-pane -S - returns it."
    : "";
  return `Each new line with ${JSON.stringify(wanted.text)} in session ${session.source} gives you a message.${gone}`;
}

async function waitForText(
  session: TerminalSession,
  { text, pattern, regex, limitMs }: Extract<TmuxCommand, { name: "wait-for-text" }>,
  host: TmuxHost,
): Promise<string> {
  const output = newOutputOf(session);
  const found = await until(
    session,
    limitMs,
    host,
    (end) => {
      const text = output.find(pattern);
      if (text !== undefined) session.knownOutputEnd = end;
      return text;
    },
    async () => {
      const hint = regex ? "" : regexHint(text, output);
      return `${JSON.stringify(text)} did not appear in the new output.${hint}`;
    },
  );
  if (found !== undefined) return found;
  const last = output.text().trimEnd().split("\n").slice(-LAST_LINES).join("\n");
  throw new Error(
    `The command ended with exit code ${exitCode(session, host.manager)}, and ${JSON.stringify(text)} did not appear.${regex ? "" : regexHint(text, output)}\nLast lines:\n${last}`,
  );
}

/** Models know -E from grep, and sometimes forget it. */
function regexHint(text: string, output: NewOutput): string {
  try {
    if (!new RegExp(text, "m").test(output.text())) return "";
  } catch {
    return "";
  }
  return " It appeared as a regular expression, which needs -E.";
}

async function waitForSilence(
  session: TerminalSession,
  { silenceMs, limitMs }: Extract<TmuxCommand, { name: "wait-for-silence" }>,
  host: TmuxHost,
): Promise<string> {
  let end = -1;
  let since = Date.now();
  await until(
    session,
    limitMs,
    host,
    () => {
      const now = session.outputStart + session.output.length;
      if (now !== end) {
        end = now;
        since = Date.now();
      }
      return Date.now() - since >= silenceMs ? true : undefined;
    },
    async () => "The output did not stop.",
  );
  return newOutputOf(session).text();
}

/** Checks until there is a value or the command ends. The limit and the user end the wait too. */
async function until<T>(
  session: TerminalSession,
  limitMs: number,
  { manager, signal }: TmuxHost,
  check: (outputEnd: number) => T | undefined,
  problem = async (): Promise<string> => "The command still runs.",
): Promise<T | undefined> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    // The first check comes late, so that send-keys of the same moment comes before it.
    await delay(Math.max(0, Math.min(CHECK_MS, deadline - Date.now())));
    const running = isRunning(session);
    // The screen has all output until here, and perhaps more.
    const end = outputEnd(session);
    await session.screenReady;
    const value = check(end);
    if (value !== undefined) return value;
    if (!running) {
      session.completionDelivered = true;
      return undefined;
    }
    const stopped = signal.aborted
      ? "The wait stopped, because the user wrote a message."
      : Date.now() < deadline
        ? undefined
        : `${await problem()} The wait ended after ${limitMs / 1_000} seconds.`;
    if (stopped === undefined) continue;
    manager.markInspected(session.source);
    throw new Error(
      `${stopped} The screen of session ${session.source}:\n${await screenText(session)}`,
    );
  }
}

function exitCode(session: TerminalSession, manager: TerminalSessionManager): number {
  const code = exitCodeOf(manager.snapshot(session));
  if (code !== undefined) return code;
  throw new Error(
    session.error ?? `The command was ${session.status}. Its exit code is not known.`,
  );
}

/** The sessions that an agent can control or still read, and not each finished command. */
function known({ manager, owner }: TmuxHost): TerminalSessionSnapshot[] {
  return manager
    .listOwnedBy(owner())
    .filter((snapshot) => snapshot.background || isRunning(snapshot));
}

function targetSession(target: string | undefined, host: TmuxHost): TerminalSession {
  const sessions = known(host);
  const running = sessions.filter(isRunning);
  const only = running.length === 0 ? sessions : running;
  const source = target ?? (only.length === 1 ? only[0]?.source : undefined);
  const session = source === undefined ? undefined : host.manager.get(source);
  if (session !== undefined) return session;
  const problem =
    target === undefined
      ? "Give the session with -t."
      : `There is no session ${target}. bash starts a session and returns it.`;
  throw new Error(`${problem}\n${formatTerminalList(sessions)}`);
}

function isRunning({ status }: Pick<TerminalSession, "status">): boolean {
  return status === "running" || status === "stopping";
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
