import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { OwnershipReport, Receipt } from "./ownership-events.ts";
import {
  ATTENDANCE_ID_LABEL,
  WORKING_DOCUMENT_LABEL,
  setTerminalLabels,
  terminalLabels,
} from "./core-rpc.ts";
import { ResourceError } from "pi-agent-ide/api/resource";
import {
  blockers,
  cascadePlan,
  descendantsReply,
  nodeLine,
  subtreeText,
  type DescendantsReply,
} from "./descendants.ts";
import {
  isBookmarkId,
  listingLines,
  type ListingLine,
  parkedAddress,
  parkedReply,
  parkedText,
  refusalText,
  selectParked,
  type ParkedItem,
} from "./parked.ts";
import { acknowledge, type RecoveryApi } from "./recovery.ts";
import {
  ReadCursor,
  agentStatusOf,
  appReason,
  clean,
  exitReason,
  finishedWithoutPi,
  oneLine,
  renderTimeline,
  replyHashOf,
  sleepDetails,
  type AgentExit,
  type AgentLifecycle,
  type Inspection,
} from "./timeline.ts";

export type RecoveryReceipt = { id: string; revision: string };
export type BroadcastOutcome = {
  terminal: string;
  outcome: "delivered" | "refused" | "unknown";
  reason?: string;
};
export interface Bridge {
  version: number;
  origin?(): Promise<{ terminal: string; pid?: number; session?: string }>;
  command(name: string, args: Record<string, unknown>): Promise<unknown>;
  ownershipReport?(args: OwnershipReport): Promise<Receipt | { state: "unsupported" }>;
  commandTracked?(
    name: string,
    args: Record<string, unknown>,
    options: { toolCallId: string | null },
  ): Promise<{ id: string; revision?: string; result: unknown }>;
  recovery?: RecoveryApi;
}
export interface HistoryItem {
  index: number;
  at: string;
  kind: string;
  tool?: string;
  text: string;
}
export interface Agent extends AgentLifecycle {
  terminal: string;
  name?: string;
  pid?: number | null;
  session?: string | null;
  withUser?: boolean;
}
export function agentLine(agent: Agent, orphanOf?: string): string {
  const status = agentStatusOf(agent);
  const reason = status === "exited" ? exitReason(agent.exit) : sleepDetails(agent);
  const orphan = orphanOf ? ` · orphan of ${orphanOf}, which is gone` : "";
  return `${agent.terminal} · ${oneLine(agent.name || agent.terminal)} · ${status}${reason ? ` · ${reason}` : ""}${orphan}`;
}
export function failure(
  code: string,
  source: string,
  message: string,
  effect: "not-applied" | "unknown" = "not-applied",
): ResourceError {
  const error = new ResourceError(code, source, effect);
  error.message = `${code}: ${message}`;
  return error;
}
/** A park or restore failure with its blocking items as data; the agent reads the code and the text. */
export function parkFailure(
  code: string,
  source: string,
  data: Record<string, unknown> = {},
  effect: "not-applied" | "unknown" = "not-applied",
): ResourceError & { data: Record<string, unknown> } {
  return Object.assign(failure(code, source, refusalText(code, data), effect), { data });
}
/** The failure for an App refusal of a parking command, or undefined for any other error. */
export function parkRefusal(error: unknown, source: string): ResourceError | undefined {
  const refusal = (error as { refusal?: unknown } | null)?.refusal;
  if (!refusal || typeof refusal !== "object") return undefined;
  const { code, data } = refusal as { code?: unknown; data?: unknown };
  if (typeof code !== "string" || !/^HERDR_PARK_[A-Z_]+$/u.test(code)) return undefined;
  return parkFailure(
    code,
    source,
    data && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : {},
  );
}
/** An App without the parking commands answers the bridge's refusal; nothing was recorded or sent. */
export const parkUnsupported = (source: string) =>
  failure(
    "HERDR_PARK_UNSUPPORTED",
    source,
    "Update Herdr App, then reload Pi to park and restore agents.",
  );
/** The child a park names: its terminal, Pi identity and the owner revision the caller holds. */
export interface ParkTarget {
  terminal: string;
  pid: number;
  session: string;
  revision: number;
}
export function address(source: string): { terminal: string; history: boolean } | undefined {
  if (!source.startsWith("herdr:")) return undefined;
  if (source === PROFILES)
    throw failure(
      "UNSUPPORTED_OPERATION",
      source,
      "herdr:profiles only lists the workflow profiles: read it. The user changes them in Herdr App's Workflow settings.",
    );
  if (parkedAddress(source))
    throw failure(
      "UNSUPPORTED_OPERATION",
      source,
      "A parked bookmark can be read, and deleted to forget it. Restore it with the restore tool.",
    );
  const match = /^herdr:(?:@terminal\/)?((?:[^\s/:#]+\/)?t[a-zA-Z0-9]+)(\/history)?$/u.exec(source);
  if (!match)
    throw failure(
      "HERDR_INVALID_ADDRESS",
      source,
      "Read herdr: and use an exact displayed terminal address.",
    );
  return { terminal: match[1], history: !!match[2] };
}
/**
 * `herdr:<terminal>/subtree` names an agent together with everything it owns. Only read and delete
 * accept it, so `address` rejects it for every other operation.
 */
export function subtreeAddress(source: string): string | undefined {
  const match = /^herdr:(?:@terminal\/)?((?:[^\s/:#]+\/)?t[a-zA-Z0-9]+)\/subtree$/u.exec(source);
  return match?.[1];
}
/** The user's workflow profiles: which model and thinking level an agent of each kind of task gets. */
export const PROFILES = "herdr:profiles";
export interface Profile {
  id: string;
  name?: string;
  description?: string;
  model: string;
  fallbackModel?: string;
  thinking?: string;
}
export function profilesText(profiles: Profile[]): string {
  if (!profiles.length)
    return "No workflow profiles. The user adds them in Herdr App's Workflow settings.";
  return profiles
    .map((profile) => {
      const fallback = profile.fallbackModel ? ` · fallback ${oneLine(profile.fallbackModel)}` : "";
      const head = `${oneLine(profile.id)} · ${oneLine(profile.name || profile.id)} · ${oneLine(profile.model)} · thinking ${oneLine(profile.thinking ?? "high")}${fallback}`;
      return profile.description?.trim() ? `${head}\n  ${oneLine(profile.description)}` : head;
    })
    .join("\n");
}
/** True when a requested terminal names a listed one; a bare terminal matches it on any machine. */
export const sameTerminal = (listed: string, requested: string) =>
  listed === requested || (!requested.includes("/") && listed.endsWith(`/${requested}`));
/** The key of the one helper at `terminal`, which may be named without its machine. */
const keyOfTerminal = (
  helpers: ReadonlyMap<string, WatchedHelper> | undefined,
  terminal: string,
): string | undefined => {
  if (helpers?.has(terminal)) return terminal;
  const matches = [...(helpers ?? [])].filter(([, helper]) =>
    sameTerminal(helper.terminal, terminal),
  );
  return matches.length === 1 ? matches[0][0] : undefined;
};
/** True when both records name the same Pi under the same ownership. */
const sameWatch = (current: WatchedHelper | undefined, known: WatchedHelper) =>
  current?.terminal === known.terminal &&
  current.root === known.root &&
  current.session === known.session &&
  current.pid === known.pid &&
  current.revision === known.revision;
/**
 * Mark `text` as sent by another agent, in the form `circus send` gives a message from a terminal process:
 * `<hc from="t7 reviewer">text</hc>`. `agent.send` and the launch tasks reach Pi through its own API,
 * not through herdr-core, so herdr-core never adds the tag and the receiver would not know the sender.
 */
export function hcTag(from: string | undefined, text: string): string {
  const sender = oneLine(from ?? "").replaceAll('"', "'");
  return sender ? `<hc from="${sender}">${text}</hc>` : text;
}
/** The sender line of an agent as `circus` writes it: its address, then its name when it has a distinct one. */
export const senderOf = (terminal: string, name?: string) => {
  const label = oneLine(name ?? "");
  return label && label !== terminal ? `${terminal} ${label}` : terminal;
};
/** How long Herdr may take to name this agent before its messages carry the bare terminal id. */
const SELF_LOOKUP_MS = 3000;
const SELF_TTL_MS = 60_000;
/** What the App answers when the caller of a request fails its check, before it dispatches the request. */
const CALLER_CHANGED =
  "The caller placement or core connection changed. Inspect Herdr before retrying.";
const CALLER_UNCHECKED =
  "The App could not validate the request's caller or command. Inspect the initiating terminal before retrying.";
const CALLER_IS_TARGET = "Do not manage the calling Pi through its own Herdr agent tool.";
const SELECTED_BY_NAME =
  "The selector resolved through a display name. Use the stable terminal id from agent.list.";
/** What the App answers when the terminal no longer holds the Pi that was read. */
const CHANGED_AGENT = [
  "The agent PID or session changed. Inspect it and use the current identity.",
  "No current Pi identity in this terminal. Inspect it before acting.",
  "The agent is no longer asleep; inspect it again",
];
/**
 * The answers to agent.remove that the App gives before it ends anything, each as the whole sentence
 * it writes; the App may append its own warning. Every other text may follow the start of the
 * closure, so only what is listed here reads as a refusal. The texts that name a missing machine
 * layout are not listed: the App also writes them after it ended the terminal.
 */
const REMOVE_REFUSALS: readonly (readonly [sentence: string, code: string])[] = [
  ...CHANGED_AGENT.map((sentence) => [sentence, "HERDR_STALE_TARGET"] as const),
  [CALLER_IS_TARGET, "HERDR_DELETE_SELF"],
  [
    "Remove only an agent in its own single-pane tab; split tabs and unrelated panes are preserved.",
    "HERDR_DELETE_SPLIT_TAB",
  ],
  [SELECTED_BY_NAME, "HERDR_UNKNOWN_AGENT"],
  [CALLER_CHANGED, "HERDR_DELETE_REFUSED"],
  [CALLER_UNCHECKED, "HERDR_DELETE_REFUSED"],
];
/** How the App begins its refusal to look up a terminal it holds nothing to inspect in. */
const UNINSPECTABLE = "Cannot inspect ";
/** How the core says it holds no such terminal, inside the App's texts. */
const NO_TERMINAL = "terminal not found";
/**
 * The code of a failed lookup of `terminal`, which the App does before it acts on an agent. The lookup
 * fails for a closed terminal and for an unreachable core, which reads as `unreachable`.
 */
function lookupRefusal(terminal: string, reason: string, unreachable: string): string | undefined {
  if (!reason.startsWith(`${UNINSPECTABLE}${terminal}: `)) return undefined;
  return reason.includes(NO_TERMINAL) ? "HERDR_UNKNOWN_AGENT" : unreachable;
}
/** The code of the refusal in the App's answer to closing `terminal`, if the answer is one. */
function refusalCode(terminal: string, reason: string): string | undefined {
  return (
    lookupRefusal(terminal, reason, "HERDR_DELETE_REFUSED") ??
    REMOVE_REFUSALS.find(([sentence]) => reason.startsWith(sentence))?.[1]
  );
}
/**
 * The refusal behind the App's answer to closing `terminal`, or undefined when nothing proves that the
 * terminal was left alone. Agents see only the code, so each cause has its own.
 */
function removeRefusal(
  source: string,
  terminal: string,
  reason: string,
): ResourceError | undefined {
  const code = refusalCode(terminal, reason);
  if (!code) return undefined;
  const messages: Partial<Record<string, string>> = {
    HERDR_STALE_TARGET: `The agent in ${terminal} changed since your last read; read it again.`,
    HERDR_DELETE_SELF: "Do not close your own terminal.",
    HERDR_UNKNOWN_AGENT: `No Pi agent at ${source}. Read herdr: for the current agents.`,
  };
  return failure(code, source, messages[code] ?? appReason(reason) ?? reason);
}
/**
 * The answers to agent.send that the App gives before it starts the delivery, each as the whole
 * sentence it writes. It may also have sent nothing after other answers, but only what is listed here
 * proves it. A refusal of the headless broker is not listed: the App also asks the broker about a
 * message it already queued, and the broker may refuse the question.
 */
const SEND_REFUSALS: ReadonlyMap<string, string> = new Map([
  ...[...CHANGED_AGENT, "The headless helper changed; no message was sent. Inspect it again."].map(
    (sentence) => [sentence, "HERDR_STALE_TARGET"] as const,
  ),
  [CALLER_IS_TARGET, "HERDR_SEND_SELF"],
  [SELECTED_BY_NAME, "HERDR_UNKNOWN_AGENT"],
  ...[
    CALLER_CHANGED,
    CALLER_UNCHECKED,
    "This machine's layout is unavailable. Try again when it reconnects.",
    "The agent was interrupted during startup. Inspect its recovered session before resuming or closing it.",
    "The agent was interrupted during startup. Inspect its recovered session before sending.",
    "The agent is still starting. Give its first message through create, not send.",
    "The Pi integration is unavailable; reload this Pi",
    "The Pi identity is unavailable",
    "The Pi follow-up message is too large",
    "The headless message is too large; no message was sent.",
    "The headless broker identity is unavailable; no message was sent.",
    "The Pi identity is unavailable; no message was sent.",
    "The Pi runtime is unavailable; no message was sent.",
    "Cannot verify the headless helper; no message was sent.",
    "The headless broker could not be reached before the deadline; no message was sent.",
    "The headless broker message route is not available; the message was not sent.",
    "The send deadline expired; no message was sent",
    "The GUI v2 connection changed. Inspect the agent before sending again.",
    "This Pi does not support GUI v2 message delivery. Reload it with the updated Herdr integration, or switch it to TUI.",
  ].map((sentence) => [sentence, "HERDR_SEND_REFUSED"] as const),
]);
/** What the App may append to a sentence: its warning last, after the advice of the GUI v2 route. */
const APP_SUFFIXES = [
  " The orchestration extension is outdated. Run reload_pi.",
  " Inspect the agent before resending.",
];
const bareSentence = (reason: string): string =>
  APP_SUFFIXES.reduce(
    (text, suffix) => (text.endsWith(suffix) ? text.slice(0, -suffix.length) : text),
    reason,
  );
/**
 * The answers the App gives to a request of this Pi before it dispatches it. A park, a restore and a
 * forget are dispatched straight to the parking code, which refuses with its own codes, so only these
 * reach them as an unknown outcome.
 */
const DISPATCH_REFUSALS: ReadonlySet<string> = new Set([
  CALLER_CHANGED,
  CALLER_UNCHECKED,
  CALLER_IS_TARGET,
]);
/**
 * The refusal behind the App's answer to a message for `terminal`, or undefined when nothing proves
 * that the message was not delivered.
 */
function sendRefusal(source: string, terminal: string, reason: string): ResourceError | undefined {
  const code =
    lookupRefusal(terminal, reason, "HERDR_SEND_REFUSED") ??
    SEND_REFUSALS.get(bareSentence(reason));
  if (!code) return undefined;
  const advice: Partial<Record<string, string>> = {
    HERDR_STALE_TARGET: `The agent in ${terminal} changed since your last read; read ${source} again before sending. `,
    HERDR_UNKNOWN_AGENT: "Read herdr: for the current agents. ",
  };
  return failure(
    code,
    source,
    `The message was not delivered. ${advice[code] ?? ""}App: ${appReason(reason)}`,
  );
}
/** What a failed request says in the App's own words, with its record when the bridge kept one. */
function appReply(error: unknown): { reason: string; request?: string } {
  const fields = (error ?? {}) as { appMessage?: unknown; requestId?: unknown };
  return {
    reason:
      typeof fields.appMessage === "string"
        ? fields.appMessage
        : error instanceof Error
          ? error.message
          : String(error),
    ...(typeof fields.requestId === "string" && { request: fields.requestId }),
  };
}
export type HelperRoute = { terminal: string; root: string; revision: number };
type WatchedHelper = HelperRoute & { session: string; pid?: number };
/** What a parked helper's old terminal address answers: the bookmark it became. */
export type ParkedMark = { bookmark: string; name: string };
type AgentIdentity = { pid: number; session: string };

export class HerdrService {
  readonly cursors = new ReadCursor();
  private readonly sends = new Map<
    string,
    { at: number; pid: number; session: string; replyHash?: string }
  >();
  private readonly sendTimes = new Map<string, number>();
  private readonly replicas = new Map<string, Set<string>>();
  private readonly watched = new Map<string, Map<string, WatchedHelper>>();
  private readonly reportedExits = new Map<string, Map<string, WatchedHelper>>();
  private readonly replicaPins = new Map<string, Map<string, string>>();
  /** Per owner session: the terminals it parked, by terminal as the App named it. */
  private readonly parkedTerminals = new Map<string, Map<string, ParkedMark>>();
  private self: { terminal: string; sender: string; name?: string; at: number } | undefined;
  private readonly activityListeners = new Set<(terminal: string) => void>();
  private readonly labelFailures = new Map<string, number>();

  onSend(listener: (terminal: string) => void): () => void {
    this.activityListeners.add(listener);
    return () => this.activityListeners.delete(listener);
  }

  /** Core RPC endpoint and this process's local terminal id, when running in a Herdr terminal. */
  get coreEndpoint(): string | undefined {
    return this.env.HC_TERMINAL_SOCKET?.trim() || undefined;
  }
  get terminalId(): string | undefined {
    return this.env.HC_TERMINAL_ID?.trim() || undefined;
  }
  private async coreTerminal(terminal: string): Promise<string> {
    const local = await this.localCoreTarget(terminal).catch(() => undefined);
    return local?.terminal ?? terminal;
  }
  /** Labels of a terminal, read through Core RPC so helpers work across machines without an App field. */
  async coreLabels(terminal: string): Promise<Record<string, string> | undefined> {
    const endpoint = this.coreEndpoint;
    if (!endpoint) return undefined;
    const target = await this.coreTerminal(terminal);
    const key = `${endpoint}\0${target}`;
    const failedAt = this.labelFailures.get(key);
    if (failedAt !== undefined && Date.now() - failedAt < 1_000) return undefined;
    try {
      const labels = await terminalLabels(endpoint, target);
      if (labels === undefined) this.labelFailures.set(key, Date.now());
      else this.labelFailures.delete(key);
      return labels;
    } catch {
      this.labelFailures.set(key, Date.now());
      return undefined;
    }
  }
  /** Write labels through Core RPC. Returns false when Core is unavailable or refuses the write. */
  async setCoreLabels(terminal: string, labels: Record<string, string>): Promise<boolean> {
    const endpoint = this.coreEndpoint;
    if (!endpoint) return false;
    try {
      const target = await this.coreTerminal(terminal);
      await setTerminalLabels(endpoint, target, labels);
      return true;
    } catch {
      return false;
    }
  }
  /** Current working-document path from the helper's Core label, if any. */
  async workingDocument(terminal: string): Promise<string | undefined> {
    const value = (await this.coreLabels(terminal))?.[WORKING_DOCUMENT_LABEL]?.trim();
    return value || undefined;
  }
  /** Remember the working document on a helper's terminal label. */
  async setWorkingDocument(terminal: string, path: string | undefined): Promise<boolean> {
    return this.setCoreLabels(terminal, { [WORKING_DOCUMENT_LABEL]: path?.trim() ?? "" });
  }

  /** Only the local machine's App address can safely be mapped to this Core's terminal IDs. */
  async localCoreTarget(
    listed: string,
  ): Promise<{ endpoint: string; terminal: string } | undefined> {
    const endpoint = this.env.HC_TERMINAL_SOCKET;
    const self = this.env.HC_TERMINAL_ID;
    if (!endpoint || !self) return undefined;
    let bridge: Bridge | undefined;
    this.pi.events.emit("herdr:bridge", {
      provide: (value: Bridge) => {
        bridge = value;
      },
    });
    const origin = await bridge?.origin?.().catch(() => undefined);
    if (!origin?.terminal.endsWith(`/${self}`)) return undefined;
    const machine = origin.terminal.slice(0, -self.length);
    if (!listed.startsWith(machine)) return undefined;
    const terminal = listed.slice(machine.length);
    if (!terminal || terminal.includes("/")) return undefined;
    return { endpoint, terminal };
  }
  constructor(
    private pi: Pick<ExtensionAPI, "events">,
    private owner: () => string,
    private env: Record<string, string | undefined> = process.env,
  ) {}
  /** This process's Herdr terminal address (`machine/t7`), from the bridge origin or local id. */
  async selfAddress(): Promise<string | undefined> {
    let bridge: Bridge | undefined;
    this.pi.events.emit("herdr:bridge", {
      provide: (value: Bridge) => {
        bridge = value;
      },
    });
    const origin = await bridge?.origin?.().catch(() => undefined);
    if (origin?.terminal) return origin.terminal;
    return this.env.HC_TERMINAL_ID?.trim() || undefined;
  }
  /**
   * The sender line of this agent, as Herdr lists it (`machine/t7 name`), or the bare terminal id when
   * Herdr does not answer in time. Undefined outside a Herdr terminal. Kept for a minute: a message
   * should not cost a listing, and an agent's name rarely changes.
   */
  async sender(): Promise<string | undefined> {
    const id = this.env.HC_TERMINAL_ID?.trim();
    if (!id) return undefined;
    if (this.self?.terminal === id && Date.now() - this.self.at < SELF_TTL_MS)
      return this.self.sender;
    try {
      let bridge: Bridge | undefined;
      this.pi.events.emit("herdr:bridge", {
        provide: (value: Bridge) => {
          bridge = value;
        },
      });
      const [agents, origin] = await Promise.race([
        Promise.all([
          this.list(),
          bridge?.origin ? bridge.origin().catch(() => undefined) : Promise.resolve(undefined),
        ]),
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error("lookup timed out")), SELF_LOOKUP_MS).unref();
        }),
      ]);
      const matches = origin?.terminal
        ? agents.filter((agent) => agent.terminal === origin.terminal)
        : agents.filter((agent) => sameTerminal(agent.terminal, id));
      const own = matches.length === 1 ? matches[0] : undefined;
      if (!own && origin?.terminal) return origin.terminal;
      if (own) {
        const sender = senderOf(own.terminal, own.name);
        this.self = { terminal: id, sender, name: oneLine(own.name ?? ""), at: Date.now() };
        return sender;
      }
    } catch {
      /* Tag with the terminal id alone; the receiver can still tell who wrote. */
    }
    return id;
  }
  /** This agent's own name as Herdr lists it, or its sender line when it has no distinct name. */
  async selfName(): Promise<string> {
    const sender = await this.sender();
    const name = this.self && this.self.sender === sender ? this.self.name : undefined;
    return name || sender || "this agent";
  }
  /** `text` tagged with this agent as its sender. */
  async tagged(text: string): Promise<string> {
    return hcTag(await this.sender(), text);
  }
  /** A known old bridge may report locally; a failed App request never grants that permission. */
  async ownershipReport(args: OwnershipReport): Promise<Receipt | { state: "unsupported" }> {
    const bridge = this.bridge();
    if (!bridge || bridge.version !== 1)
      throw failure("HERDR_UNAVAILABLE", `herdr:${args.target.terminal}`, "Herdr is unavailable.");
    if (!bridge.ownershipReport) return { state: "unsupported" };
    return await bridge.ownershipReport(args);
  }

  private bridge(): Bridge | undefined {
    let bridge: Bridge | undefined;
    this.pi.events.emit("herdr:bridge", { provide: (value: Bridge) => (bridge = value) });
    return bridge;
  }
  async command<T>(
    name: string,
    args: Record<string, unknown>,
    source: string,
    tracked?: string | null,
    receipts?: RecoveryReceipt[],
  ): Promise<T> {
    const bridge = this.bridge();
    if (!bridge || bridge.version !== 1)
      throw failure(
        "HERDR_UNAVAILABLE",
        source,
        !bridge && this.terminalId
          ? "No Herdr App serves this Pi, so this tool does not work here. Use the circus command instead: circus --skill explains how to start helpers, follow them and send messages. If this Pi runs in Herdr App, update the App and reload Pi."
          : "Run Pi in a Herdr terminal with a current Herdr App, then reload Pi.",
      );
    let result: unknown;
    try {
      if (tracked !== undefined && bridge.commandTracked) {
        const reply = await bridge.commandTracked(name, args, { toolCallId: tracked });
        result = reply.result;
        if (typeof reply.id === "string" && typeof reply.revision === "string")
          receipts?.push({ id: reply.id, revision: reply.revision });
      } else result = await bridge.command(name, args);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && "effect" in error) {
        if (error.code === "HERDR_NOT_SUBMITTED" && error.effect === "not-applied") {
          const reason = "reason" in error ? error.reason : undefined;
          if (reason === "app-version")
            throw failure("HERDR_RECOVERY_UNSUPPORTED", source, "Update Herdr App and reload Pi.");
          if (reason === "storage")
            throw failure(
              "HERDR_RECOVERY_STORAGE",
              source,
              "Check recovery storage and saved outcomes before retrying.",
            );
          const appMessage = appReason("message" in error ? error.message : undefined);
          const appDetail = appMessage ? ` App: ${appMessage}` : "";
          // A definite refusal of a park or restore names its cause and the blocking items.
          const refusal = "refusal" in error ? error.refusal : undefined;
          const detail =
            reason === "refused"
              ? `The App refused the request; nothing changed.${appDetail}`
              : reason === "deadline"
                ? `The App request was not submitted (deadline). Wait for the App to respond, then retry.${appDetail}`
                : reason === "size"
                  ? `The App request was not submitted (size limit). Shorten the request input before retrying.${appDetail}`
                  : reason === "busy" || reason === "queue"
                    ? "The App request was not submitted. Wait for other Herdr requests to finish, then retry."
                    : "The App request was not submitted. Check the recovery guide before retrying.";
          throw Object.assign(failure("HERDR_NOT_SUBMITTED", source, detail), {
            reason: typeof reason === "string" ? reason : undefined,
            ...(refusal !== undefined && { refusal }),
          });
        }
        const reason = appReason("message" in error ? error.message : undefined);
        const detail = reason ? ` App: ${reason}` : "";
        if (
          name === "agent.send" &&
          error.code === "HERDR_WAKE_FAILED" &&
          error.effect === "message-not-sent"
        ) {
          if (
            "requestId" in error &&
            typeof error.requestId === "string" &&
            "revision" in error &&
            typeof error.revision === "string"
          )
            receipts?.push({ id: error.requestId, revision: error.revision });
          throw failure(
            "HERDR_WAKE_FAILED",
            source,
            `The message was not sent. Check the target before retrying.${detail}`,
          );
        }
        if (error.code === "HERDR_OUTCOME_UNKNOWN" && error.effect === "unknown")
          throw Object.assign(
            failure(
              "HERDR_OUTCOME_UNKNOWN",
              source,
              name === "agent.send"
                ? `Delivery is unknown.${detail} Inspect ${source} before resending; do not retry without checking.`
                : `The request's outcome is unknown. Inspect its effects before retrying a mutation.${detail}`,
              "unknown",
            ),
            // The App's own words and record, for a caller that can tell from them what happened.
            {
              appMessage: "message" in error ? error.message : undefined,
              requestId: "requestId" in error ? error.requestId : undefined,
            },
          );
      }
      throw error;
    }
    if (result && typeof result === "object" && "error" in result)
      throw new Error(String(result.error));
    return result as T;
  }
  /**
   * The refusal that `classify` reads in the App's answer to a failed request. The App keeps a failed
   * request and reports it later as an interrupted one; a refusal is answered here and did nothing,
   * so its record is acknowledged.
   */
  private async settledRefusal(
    error: unknown,
    classify: (reason: string) => ResourceError | undefined,
  ): Promise<ResourceError | undefined> {
    const { reason, request } = appReply(error);
    const refusal = classify(reason);
    if (refusal) await this.settleRecord(request);
    return refusal;
  }
  /** The refusal behind a failed agent.remove, if it is one. */
  private async refusedRemoval(
    source: string,
    terminal: string,
    error: unknown,
  ): Promise<ResourceError | undefined> {
    // The bridge already says so when the request was not submitted.
    if (error instanceof ResourceError && error.code !== "HERDR_OUTCOME_UNKNOWN") return undefined;
    return this.settledRefusal(error, (reason) => removeRefusal(source, terminal, reason));
  }
  /** agent.send, with an answer that proves nothing was delivered reported as a refusal. */
  private async deliver(
    source: string,
    terminal: string,
    args: Record<string, unknown>,
    receipts?: RecoveryReceipt[],
  ): Promise<void> {
    try {
      await this.command("agent.send", args, source, null, receipts);
    } catch (error) {
      // Only the App's own answer counts: an untyped transport error may resemble one.
      if (!(error instanceof ResourceError) || error.code !== "HERDR_OUTCOME_UNKNOWN") throw error;
      const refusal = await this.settledRefusal(error, (reason) =>
        sendRefusal(source, terminal, reason),
      );
      throw refusal ?? error;
    }
  }
  /** The refusal behind a failed park, restore or forget that the App never dispatched. */
  async refusedBeforeDispatch(source: string, error: unknown): Promise<ResourceError | undefined> {
    if (!(error instanceof ResourceError) || error.code !== "HERDR_OUTCOME_UNKNOWN")
      return undefined;
    return this.settledRefusal(error, (reason) =>
      DISPATCH_REFUSALS.has(bareSentence(reason))
        ? failure("HERDR_PARK_REFUSED", source, `Nothing changed. App: ${appReason(reason)}`)
        : undefined,
    );
  }
  private async settleRecord(request: string | undefined): Promise<void> {
    const recovery = this.bridge()?.recovery;
    if (!request || !recovery) return;
    try {
      await acknowledge(recovery, request);
    } catch {
      /* The record stays, and recovery reports it. */
    }
  }
  async list(tracked = false, receipts?: RecoveryReceipt[]): Promise<Agent[]> {
    const result = await this.command<{ agents: Agent[] }>(
      "agent.list",
      {},
      "herdr:",
      tracked ? null : undefined,
      receipts,
    );
    if (!Array.isArray(result.agents))
      throw failure(
        "HERDR_INVALID_REPLY",
        "herdr:",
        "Herdr returned an invalid agent list. Update the App and reload Pi.",
      );
    return result.agents;
  }
  /** The user's workflow profiles, read fresh each time so added and removed ones show at once. */
  async profiles(receipts?: RecoveryReceipt[]): Promise<Profile[]> {
    const result = await this.command<{ profiles?: unknown }>(
      "workflow.get",
      {},
      PROFILES,
      null,
      receipts,
    );
    if (
      !Array.isArray(result.profiles) ||
      !result.profiles.every(
        (item: unknown) =>
          item !== null &&
          typeof item === "object" &&
          "id" in item &&
          typeof item.id === "string" &&
          "model" in item &&
          typeof item.model === "string",
      )
    )
      throw failure(
        "HERDR_INVALID_REPLY",
        PROFILES,
        "Herdr returned invalid workflow profiles. Update the App and reload Pi.",
      );
    return result.profiles as Profile[];
  }
  async read(source: string, budget: number, receipts?: RecoveryReceipt[]): Promise<string> {
    if (source === "herdr:")
      return (await this.listing(receipts, true)).map((item) => item.line).join("\n");
    if (source === PROFILES) return profilesText(await this.profiles(receipts));
    const bookmark = parkedAddress(source);
    if (bookmark) return parkedText(await this.parkedBookmark(source, bookmark));
    const subtree = subtreeAddress(source);
    if (subtree) {
      const reply = await this.descendants(subtree, source, receipts, true);
      if (!reply)
        throw failure("HERDR_DELETE_UNSUPPORTED", source, "Update Herdr App, then reload Pi.");
      return subtreeText(reply);
    }
    const named = address(source);
    if (named && !named.history) this.refuseParked(source, named.terminal);
    return this.render(await this.inspect(source, true, receipts), budget);
  }
  /**
   * The lines of the `herdr:` listing: one per agent, then the parked bookmarks. A search matches these
   * lines, so it passes the same numbering the read shows.
   */
  async listing(receipts?: RecoveryReceipt[], withOrphans = false): Promise<ListingLine[]> {
    const agents = await this.list(true, receipts);
    const orphans = withOrphans ? await this.orphans(agents) : new Map<string, string>();
    const labelled = await Promise.all(
      agents.map(async (agent) => {
        const labels = await this.coreLabels(agent.terminal);
        return labels?.[ATTENDANCE_ID_LABEL] ? { ...agent, withUser: true } : agent;
      }),
    );
    const lines = labelled.map((agent) => agentLine(agent, orphans.get(agent.terminal)));
    return listingLines(lines, await this.parkedQuietly());
  }
  /** The caller's parked bookmarks. Undefined when the App has no parking commands. */
  async parked(source = "herdr:"): Promise<ParkedItem[] | undefined> {
    let value: unknown;
    try {
      value = await this.command("agent.parked", {}, source);
    } catch (error) {
      if (error instanceof Error && /Unsupported Herdr bridge command/iu.test(error.message))
        return undefined;
      throw error;
    }
    const items = parkedReply(value);
    if (!items)
      throw failure(
        "HERDR_INVALID_REPLY",
        source,
        "Herdr returned an invalid list of parked agents. Update the App and reload Pi.",
      );
    return items;
  }
  /** A listing never fails because of its extra section: without the commands or on error, omit it. */
  private async parkedQuietly(): Promise<ParkedItem[]> {
    try {
      return (await this.parked()) ?? [];
    } catch {
      return [];
    }
  }
  /** The one bookmark an id or a name selects. */
  async parkedBookmark(source: string, selector: string): Promise<ParkedItem> {
    const items = await this.parked(source);
    if (!items) throw parkUnsupported(source);
    const matches = selectParked(items, selector);
    if (matches.length !== 1)
      throw parkFailure("HERDR_PARK_UNKNOWN", source, {
        id: selector,
        ...(matches.length > 1 && { matches: matches.map((entry) => entry.id) }),
      });
    return matches[0];
  }
  /** Forget a bookmark by id or name; its session file stays where it is. */
  async forgetParked(
    source: string,
    receipts?: RecoveryReceipt[],
  ): Promise<{ id: string; name: string }> {
    const selector = parkedAddress(source);
    if (!selector) throw failure("HERDR_INVALID_ADDRESS", source, "Use herdr:parked/<id>.");
    const id = isBookmarkId(selector) ? selector : (await this.parkedBookmark(source, selector)).id;
    let reply: { outcome?: unknown; id?: unknown; name?: unknown } | null;
    try {
      reply = await this.command("agent.parked.forget", { id }, source, null, receipts);
    } catch (error) {
      const refused =
        parkRefusal(error, source) ?? (await this.refusedBeforeDispatch(source, error));
      if (refused) throw refused;
      if (error instanceof Error && /Unsupported Herdr bridge command/iu.test(error.message))
        throw parkUnsupported(source);
      throw error;
    }
    if (reply?.outcome !== "forgotten" || typeof reply.id !== "string")
      throw failure(
        "HERDR_INVALID_REPLY",
        source,
        "Herdr did not confirm that the bookmark was forgotten. Read herdr: to check.",
        "unknown",
      );
    this.unmarkParked(reply.id);
    return { id: reply.id, name: typeof reply.name === "string" ? reply.name : id };
  }
  /** Remember that this session parked `terminal`, so a later read of its old address can say so. */
  markParked(terminal: string, mark: ParkedMark): void {
    const owner = this.owner();
    let marks = this.parkedTerminals.get(owner);
    if (!marks) this.parkedTerminals.set(owner, (marks = new Map<string, ParkedMark>()));
    marks.set(terminal, mark);
  }
  /** A restored helper runs under a new address; its old one is not parked any more. */
  unmarkParked(bookmark: string): void {
    for (const marks of this.parkedTerminals.values())
      for (const [terminal, mark] of marks) if (mark.bookmark === bookmark) marks.delete(terminal);
  }
  parkedMark(terminal: string): ParkedMark | undefined {
    for (const [listed, mark] of this.parkedTerminals.get(this.owner()) ?? [])
      if (sameTerminal(listed, terminal)) return mark;
  }
  private refuseParked(source: string, terminal: string): void {
    const mark = this.parkedMark(terminal);
    if (mark) throw parkFailure("HERDR_PARKED", source, { ...mark, terminal });
  }
  /**
   * The identity a park is checked against: the child's current terminal and Pi, and the owner revision
   * its follow holds. An agent that is not followed has its owner read from the App instead.
   */
  async parkTarget(source: string): Promise<ParkTarget> {
    const target = address(source);
    if (!target || target.history)
      throw failure("UNSUPPORTED_OPERATION", source, "Park herdr:<terminal>.");
    this.refuseParked(source, target.terminal);
    const { terminal, identity, revision } = await this.mutationIdentity(source, target.terminal);
    if (!identity)
      throw failure(
        "HERDR_READ_FIRST",
        source,
        `Read ${source} in this session before parking it.`,
      );
    if (revision !== undefined) return { terminal, ...identity, revision };
    const current = await this.command<{
      owner?: { terminal?: string; session?: string } | null;
      revision?: number;
    } | null>("agent.ownership", { action: "read", terminal, expected: identity }, source);
    if (!current?.owner) throw parkFailure("HERDR_PARK_NOT_HELPER", source, { relation: null });
    if (current.owner.session !== this.owner() || typeof current.revision !== "number")
      throw parkFailure("HERDR_PARK_NOT_OWNER", source, { owner: current.owner });
    return { terminal, ...identity, revision: current.revision };
  }
  /**
   * The owner tree below `terminal`, or every owned agent without one. Undefined when the App is too old
   * to know descendants; a reply of another shape is an invalid reply.
   */
  async descendants(
    terminal: string | undefined,
    source: string,
    receipts?: RecoveryReceipt[],
    tracked = false,
  ): Promise<DescendantsReply | undefined> {
    let value: unknown;
    try {
      // Only a read the caller asked for leaves a receipt; a check inside a delete is not evidence.
      value = await this.command(
        "agent.descendants",
        terminal === undefined ? {} : { terminal },
        source,
        tracked ? null : undefined,
        receipts,
      );
    } catch (error) {
      if (error instanceof Error && /Unsupported Herdr bridge command/iu.test(error.message))
        return undefined;
      throw error;
    }
    const reply = descendantsReply(value);
    if (!reply || (terminal !== undefined && !reply.target))
      throw failure(
        "HERDR_INVALID_REPLY",
        source,
        "Herdr returned an invalid descendants list. Update the App and reload Pi.",
      );
    return reply;
  }
  /** The listed agents whose owner is gone, by terminal. A listing never fails because of this lookup. */
  private async orphans(agents: Agent[]): Promise<Map<string, string>> {
    const marks = new Map<string, string>();
    if (!agents.length) return marks;
    try {
      const reply = await this.descendants(undefined, "herdr:");
      for (const item of reply?.descendants ?? [])
        if (item.orphan && item.parent) marks.set(item.terminal, item.parent);
    } catch {
      /* No marks beat no listing. */
    }
    return marks;
  }
  async inspect(
    source: string,
    tracked = false,
    receipts?: RecoveryReceipt[],
  ): Promise<Inspection> {
    const target = address(source);
    if (!target) throw failure("HERDR_INVALID_ADDRESS", source, "Use a Herdr agent address.");
    const labelsPromise = this.coreLabels(target.terminal);
    const value = await this.command<Partial<Inspection> | null>(
      "agent.inspect",
      { terminal: target.terminal },
      source,
      tracked ? null : undefined,
      receipts,
    );
    const lifecycle = value as (AgentLifecycle & { terminal?: string; pid?: unknown }) | null;
    if (lifecycle?.exited === true && lifecycle.terminal === target.terminal && !lifecycle.pid) {
      const reason = exitReason(lifecycle.exit);
      throw failure(
        "HERDR_AGENT_EXITED",
        source,
        `The Pi in ${target.terminal} exited${reason ? ` (${reason})` : ""}, so there is no timeline to read.`,
      );
    }
    if (
      !value?.inspection ||
      !Array.isArray(value.inspection.events) ||
      typeof value.inspection.busy !== "boolean" ||
      typeof value.pid !== "number" ||
      typeof value.session !== "string" ||
      value.terminal !== target.terminal
    )
      throw failure(
        "HERDR_INVALID_REPLY",
        source,
        "Herdr returned an invalid timeline. Update the App and reload the target Pi.",
      );
    const checked = value as Inspection;
    const labels = await labelsPromise;
    const attendance = !!labels?.[ATTENDANCE_ID_LABEL]?.trim();
    const attendanceUnavailable = labels === undefined && !!this.coreEndpoint;
    const workingDocument =
      checked.inspection.workingDocument?.trim() ||
      labels?.[WORKING_DOCUMENT_LABEL]?.trim() ||
      undefined;
    if (!attendance && !workingDocument && !attendanceUnavailable) return checked;
    return {
      ...checked,
      inspection: {
        ...checked.inspection,
        ...(attendance && { withUser: true }),
        ...(attendanceUnavailable && { attendanceUnavailable: true }),
        ...(workingDocument && { workingDocument }),
      },
    };
  }
  /** Finished Pi terminals may be absent from the catalog. Do not query their vanished sockets. */
  async retainedExit(
    terminal: string,
  ): Promise<(AgentLifecycle & { pid?: number; session?: string }) | undefined> {
    const reply = await this.command<
      (AgentLifecycle & { terminal?: string; pid?: number; session?: string }) | null
    >("agent.inspect", { terminal, screen: false }, `herdr:${terminal}`);
    // The App decides "exited" from the Pi's identity being gone: a finished terminal, a recorded exit, or
    // a live terminal whose Pi left it to a shell. Only the first two carry exit details.
    return reply?.terminal === terminal && reply.exited === true ? reply : undefined;
  }

  /** Render an inspection as a read: advances the reply cursor and authorizes a later send. */
  render(value: Inspection, budget: number): string {
    const owner = this.owner();
    const rendered = renderTimeline(value, budget, this.cursors.seen(owner, value));
    // Never let a completed read from a replaced owner authorize the new session.
    if (owner === this.owner() && !value.exit) this.cursors.record(owner, value);
    return rendered;
  }
  /** Deadline while a message this session sent may not have reached the idle agent yet. */
  sendPendingUntil(value: Inspection, graceMs: number, now = Date.now()): number | undefined {
    const key = `${this.owner()}\0${value.terminal}`,
      sent = this.sends.get(key);
    if (!sent) return undefined;
    if (
      now - sent.at > graceMs ||
      sent.pid !== value.pid ||
      sent.session !== value.session ||
      replyHashOf(value) !== sent.replyHash
    ) {
      this.sends.delete(key);
      return undefined;
    }
    return sent.at + graceMs + 1;
  }
  /** Replicas this session started; it may message and close them without reading them first. */
  adopt(terminal: string): void {
    const owner = this.owner();
    let terminals = this.replicas.get(owner);
    if (!terminals) this.replicas.set(owner, (terminals = new Set()));
    terminals.add(terminal);
  }
  /**
   * A helper whose exit the owner was told of, followed again and not yet verified. Unlike a watch
   * it grants nothing while its Pi may run: only the App saying it exited lets it be deleted.
   */
  rememberExit(key: string, value: WatchedHelper): void {
    const owner = this.owner();
    let helpers = this.reportedExits.get(owner);
    if (!helpers) this.reportedExits.set(owner, (helpers = new Map<string, WatchedHelper>()));
    helpers.set(key, value);
  }

  /** Record an ownership-verified watch under its stable key and current address. */
  watchHelper(key: string, value: WatchedHelper): void {
    this.adopt(key);
    const owner = this.owner();
    let helpers = this.watched.get(owner);
    if (!helpers) this.watched.set(owner, (helpers = new Map<string, WatchedHelper>()));
    const previous = helpers.get(key);
    if (previous && previous.terminal !== value.terminal) {
      this.cursors.forget(owner, previous.terminal);
      this.acknowledge(previous.terminal);
    }
    helpers.set(key, value);
  }

  watchedKey(terminal: string): string | undefined {
    return keyOfTerminal(this.watched.get(this.owner()), terminal);
  }

  watchedTerminal(key: string): string {
    return this.watched.get(this.owner())?.get(key)?.terminal ?? key;
  }

  /** Only the authenticated holder can resolve a committed ownership handoff. */
  async locateHelper(
    terminal: string,
    session: string,
    options?: { requireSupport: boolean },
  ): Promise<HelperRoute | null> {
    const source = `herdr:${terminal}`;
    let value: unknown;
    try {
      value = await this.command("agent.helper-locate", { terminal, session }, source);
    } catch (error) {
      if (
        !options?.requireSupport &&
        error instanceof Error &&
        /Unsupported Herdr bridge command/iu.test(error.message)
      )
        return null;
      throw error;
    }
    if (value === null) return null;
    if (
      !value ||
      typeof value !== "object" ||
      !("terminal" in value) ||
      typeof value.terminal !== "string" ||
      !("root" in value) ||
      typeof value.root !== "string" ||
      !("revision" in value) ||
      typeof value.revision !== "number" ||
      !Number.isSafeInteger(value.revision) ||
      value.revision < 0 ||
      address(`herdr:${value.terminal}`)?.terminal !== value.terminal ||
      address(`herdr:${value.root}`)?.terminal !== value.root
    )
      throw failure("HERDR_INVALID_REPLY", source, "The App returned an invalid helper route.");
    return { terminal: value.terminal, root: value.root, revision: value.revision };
  }

  /** Resolve a known watch without treating an unrelated Read as ownership proof. */
  async resolveWatchedTerminal(terminal: string): Promise<string> {
    const owner = this.owner();
    const key = this.watchedKey(terminal) ?? terminal;
    const helper = this.watched.get(owner)?.get(key);
    if (!helper) return terminal;
    const route = await this.locateHelper(helper.root, helper.session);
    if (
      owner !== this.owner() ||
      this.watched.get(owner)?.get(key) !== helper ||
      (route
        ? route.root !== helper.root || route.revision !== helper.revision
        : helper.terminal !== helper.root)
    )
      throw failure(
        "HERDR_STALE_TARGET",
        `herdr:${terminal}`,
        "The helper's ownership changed. Check its current address and ownership.",
      );
    return route?.terminal ?? helper.terminal;
  }

  private async mutationIdentity(
    source: string,
    terminal: string,
  ): Promise<{
    terminal: string;
    identity: AgentIdentity | undefined;
    revision?: number;
    ended?: AgentLifecycle & { session?: string | null };
  }> {
    const owner = this.owner();
    const key = this.watchedKey(terminal) ?? terminal;
    const helper = this.watched.get(owner)?.get(key);
    if (!helper) return { terminal, identity: await this.identity(source, terminal) };
    if (terminal !== key && terminal !== helper.terminal) {
      const agents = await this.list();
      const matches = agents.filter((agent) => sameTerminal(agent.terminal, terminal));
      if (matches.length !== 1 || matches[0].terminal !== helper.terminal)
        throw failure(
          "HERDR_AMBIGUOUS_ADDRESS",
          source,
          "Use the helper's exact terminal address.",
        );
    }
    const physical = await this.resolveWatchedTerminal(terminal);
    const value = await this.inspect(`herdr:${physical}`);
    const changed = () =>
      failure(
        "HERDR_STALE_TARGET",
        source,
        "The helper's Pi or ownership changed. Check its current address and ownership.",
      );
    if (value.session !== helper.session) throw changed();
    const identity = { pid: value.pid, session: value.session };
    const current = await this.command<{
      owner: { session: string } | null;
      revision: number;
    } | null>(
      "agent.ownership",
      { action: "read", terminal: physical, expected: identity },
      source,
    );
    if (
      owner !== this.owner() ||
      this.watched.get(owner)?.get(key) !== helper ||
      current?.owner?.session !== owner ||
      current.revision !== helper.revision
    )
      throw changed();
    return { terminal: physical, identity, revision: helper.revision };
  }

  /**
   * A followed helper the App says has exited, with the identity its Pi had while it ran. It has
   * none now, so the ownership it was followed under is all there is to check.
   */
  private async exitedHelper(source: string, terminal: string) {
    const owner = this.owner();
    const key =
      this.watchedKey(terminal) ??
      keyOfTerminal(this.reportedExits.get(owner), terminal) ??
      terminal;
    const known = () =>
      this.watched.get(owner)?.get(key) ?? this.reportedExits.get(owner)?.get(key);
    const helper = known();
    if (!helper?.pid) return;
    const ended = await this.retainedExit(helper.terminal).catch(() => undefined);
    if (!ended) return;
    // A Pi that left a shell may answer no ownership read without its identity.
    const current = await this.command<{
      owner?: { session?: string } | null;
      revision?: number;
    } | null>("agent.ownership", { action: "read", terminal: helper.terminal }, source).catch(
      () => undefined,
    );
    // The follow may verify the helper meanwhile and record it anew, so compare what was recorded.
    if (
      owner !== this.owner() ||
      !sameWatch(known(), helper) ||
      (current && (current.owner?.session !== owner || current.revision !== helper.revision))
    )
      throw failure(
        "HERDR_STALE_TARGET",
        source,
        "The helper's ownership changed. Check its current address and ownership.",
      );
    return {
      terminal: helper.terminal,
      identity: { pid: helper.pid, session: helper.session },
      revision: helper.revision,
      ended,
    };
  }

  /** End the automatic authority granted to a followed helper. */
  unadopt(terminal: string, owner = this.owner(), exact = false): void {
    const helpers = this.watched.get(owner);
    const helper = helpers?.get(terminal);
    if (helper) {
      this.cursors.forget(owner, helper.terminal);
      this.sends.delete(`${owner}\0${helper.terminal}`);
      helpers?.delete(terminal);
    }
    this.reportedExits.get(owner)?.delete(terminal);
    const terminals = this.replicas.get(owner);
    for (const value of terminals ?? [])
      if (exact ? value === terminal : sameTerminal(value, terminal)) terminals?.delete(value);
    const pins = this.replicaPins.get(owner);
    for (const [key, value] of pins ?? []) {
      if (exact ? key === terminal : sameTerminal(key, terminal)) {
        this.cursors.forget(owner, value);
        pins?.delete(key);
      }
    }
    this.cursors.forget(owner, terminal);
  }
  /** The identity a write or delete is checked against: the last read, or a replica's current one. */
  private async identity(
    source: string,
    terminal: string,
  ): Promise<{ pid: number; session: string } | undefined> {
    const owner = this.owner(),
      known = this.cursors.identity(owner, terminal);
    if (
      known ||
      ![...(this.replicas.get(owner) ?? [])].some((replica) => sameTerminal(replica, terminal))
    )
      return known;
    let value: Inspection;
    try {
      value = await this.inspect(source);
    } catch (error) {
      if (error instanceof ResourceError) throw error;
      throw failure(
        "HERDR_REPLICA_STARTING",
        source,
        `The replica in ${terminal} does not answer yet; it may still be starting. Try again shortly.`,
      );
    }
    if (owner === this.owner()) {
      this.cursors.pin(owner, value);
      let pins = this.replicaPins.get(owner);
      if (!pins) this.replicaPins.set(owner, (pins = new Map<string, string>()));
      pins.set(terminal, value.terminal);
    }
    return this.cursors.identity(owner, terminal);
  }
  /**
   * The recorded owner of this agent, proven by the App for this Pi's own identity: its terminal and
   * Pi session. Undefined without a Herdr bridge, an origin for this session or an owner.
   */
  private async ownerHolder(
    source: string,
  ): Promise<{ terminal: string; session: string } | undefined> {
    const session = this.owner();
    let bridge: Bridge | undefined;
    this.pi.events.emit("herdr:bridge", {
      provide: (value: Bridge) => {
        bridge = value;
      },
    });
    const origin = await bridge?.origin?.();
    if (!origin || origin.session !== session || !Number.isSafeInteger(origin.pid) || !origin.pid)
      return;
    const ownership = await this.command<{
      owner?: { terminal?: string; session?: string } | null;
    } | null>(
      "agent.ownership",
      { action: "read", terminal: origin.terminal, expected: { pid: origin.pid, session } },
      source,
    );
    const holder = ownership?.owner;
    if (!holder?.terminal || !holder.session) return;
    return { terminal: holder.terminal, session: holder.session };
  }
  /** The `herdr:` address of this agent's recorded owner, or undefined when it has none. */
  async ownerAddress(): Promise<string | undefined> {
    try {
      const holder = await this.ownerHolder("herdr:");
      return holder && `herdr:${holder.terminal}`;
    } catch {
      return undefined;
    }
  }
  /** A helper may message its current owner without granting authority to delete it. */
  private async ownerIdentity(
    source: string,
    terminal: string,
  ): Promise<{ pid: number; session: string } | undefined> {
    const session = this.owner();
    try {
      const holder = await this.ownerHolder(source);
      if (!holder || !sameTerminal(holder.terminal, terminal)) return;
      const target = await this.inspect(source);
      if (session !== this.owner() || target.session !== holder.session) return;
      return { pid: target.pid, session: target.session };
    } catch {
      // No ownership proof means the normal read-first rule still applies.
      return;
    }
  }
  /** Drop the last read of this agent, so that the next write no longer checks against it. */
  forgetRead(source: string): void {
    const target = address(source);
    if (target) this.cursors.forget(this.owner(), target.terminal);
  }
  /** Forget a recorded send once the agent was seen working on it. */
  acknowledge(terminal: string): void {
    this.sends.delete(`${this.owner()}\0${terminal}`);
  }
  /** True when this owner sent a message to the terminal at or after `since`. */
  recentSend(terminal: string, since: number): boolean {
    for (const [sentTerminal, at] of this.sendTimes)
      if (at >= since && sameTerminal(sentTerminal, terminal)) return true;
    return false;
  }
  async history(
    source: string,
    params: Record<string, unknown>,
    receipts?: RecoveryReceipt[],
  ): Promise<HistoryItem[]> {
    const target = address(source);
    if (!target) throw failure("HERDR_INVALID_ADDRESS", source, "Use a Herdr agent address.");
    this.refuseParked(source, target.terminal);
    const result = await this.command<{ items?: HistoryItem[]; matches?: HistoryItem[] }>(
      "agent.history",
      { terminal: target.terminal, ...params },
      source,
      null,
      receipts,
    );
    const items = params.query === undefined ? result.items : result.matches;
    if (!Array.isArray(items))
      throw failure("HERDR_INVALID_REPLY", source, "Herdr returned an invalid history page.");
    return items;
  }
  async send(source: string, message: string, receipts?: RecoveryReceipt[]): Promise<void> {
    const target = address(source);
    if (!target || target.history)
      throw failure("UNSUPPORTED_OPERATION", source, "Write a message to herdr:<terminal>.");
    this.refuseParked(source, target.terminal);
    const owner = this.owner();
    const resolved = await this.mutationIdentity(source, target.terminal);
    const identity = resolved.identity ?? (await this.ownerIdentity(source, resolved.terminal));
    if (!identity)
      throw failure(
        "HERDR_READ_FIRST",
        source,
        `Read ${source} in this session before sending a message.`,
      );
    if (!message.trim())
      throw failure("HERDR_INVALID_MESSAGE", source, "Supply a non-empty message.");
    try {
      await this.deliver(
        source,
        resolved.terminal,
        { terminal: resolved.terminal, ...identity, message: await this.tagged(message) },
        receipts,
      );
      this.sendTimes.set(resolved.terminal, Date.now());
      this.sends.set(`${owner}\0${resolved.terminal}`, {
        at: Date.now(),
        ...identity,
        replyHash: this.cursors.replyHash(owner, resolved.terminal),
      });
      for (const listener of this.activityListeners) listener(resolved.terminal);
    } catch (error) {
      if (error instanceof ResourceError) throw error;
      // An untyped transport error may arrive after delivery, even if its text resembles a refusal.
      // Do not echo an unverified claim that the message was not submitted.
      throw failure(
        "HERDR_SEND_FAILED",
        source,
        `Delivery is unknown. Inspect ${source} before retrying; do not resend without checking.`,
        "unknown",
      );
    }
  }
  private async machineCatalog(
    source: string,
  ): Promise<{ local: { name: string }; machines: { name: string }[] }> {
    let catalog: { local?: { name?: string }; machines?: ({ name?: string } | null)[] } | null;
    try {
      catalog = await this.command("machine.list", {}, source);
    } catch (error) {
      if (error instanceof ResourceError) throw error;
      throw failure(
        "HERDR_UNAVAILABLE",
        source,
        "Cannot read the initiating App's machine registry. Update Herdr App and reload Pi before retrying.",
      );
    }
    if (
      typeof catalog?.local?.name !== "string" ||
      !Array.isArray(catalog.machines) ||
      catalog.machines.some((machine) => !machine || typeof machine.name !== "string")
    )
      throw failure(
        "HERDR_INVALID_REPLY",
        source,
        "Herdr returned an invalid machine list. Update the App and reload Pi.",
      );
    return catalog as { local: { name: string }; machines: { name: string }[] };
  }
  private assertUnambiguousMachine(source: string, selector: string, agents: Agent[]): void {
    const terminals = agents
      .filter((agent) => sameTerminal(agent.terminal, selector))
      .map((agent) => `herdr:@terminal/${agent.terminal}`);
    if (terminals.length)
      throw failure(
        "HERDR_AMBIGUOUS_ADDRESS",
        source,
        `This names machine herdr:@machine/${selector} and terminal ${terminals.join(", ")}. Use an explicit address.`,
      );
  }
  /** Resolve a bare terminal-shaped selector against both namespaces before any write. */
  async isBroadcast(source: string): Promise<boolean> {
    if (
      source === "herdr:" ||
      source === "herdr:@helpers" ||
      /^herdr:@machine\/[a-z0-9_.-]+$/u.test(source)
    )
      return true;
    if (source === PROFILES) return false;
    const selector = source.slice("herdr:".length);
    if (!/^[^\s/:#]+$/u.test(selector)) return false;
    if (!/^t[a-zA-Z0-9]+$/u.test(selector)) return true;
    const catalog = await this.machineCatalog(source);
    const machine =
      catalog.local.name === selector || catalog.machines.some((item) => item.name === selector);
    if (!machine) return false;
    const agents = await this.list();
    this.assertUnambiguousMachine(source, selector, agents);
    return true;
  }
  /** Send to a snapshot of the listed recipients, without authorizing later single-agent writes. */
  async broadcast(
    source: string,
    message: string,
    receipts?: RecoveryReceipt[],
  ): Promise<BroadcastOutcome[]> {
    if (!message.trim())
      throw failure("HERDR_INVALID_MESSAGE", source, "Supply a non-empty message.");
    const self = this.env.HC_TERMINAL_ID?.trim();
    const owner = this.owner();
    const agents = await this.list(true, receipts);
    let bridge: Bridge | undefined;
    this.pi.events.emit("herdr:bridge", {
      provide: (value: Bridge) => {
        bridge = value;
      },
    });
    const origin = bridge?.origin ? await bridge.origin().catch(() => undefined) : undefined;
    const matches = agents.filter((agent) =>
      origin ? agent.terminal === origin.terminal : !!self && sameTerminal(agent.terminal, self),
    );
    if (matches.length !== 1)
      throw failure(
        "HERDR_UNAVAILABLE",
        source,
        "The sender cannot be uniquely identified in the current agent list.",
      );
    const own = matches[0];
    const selector = source.startsWith("herdr:@machine/")
      ? source.slice("herdr:@machine/".length)
      : source.slice("herdr:".length);
    const helpers = new Set(
      [...(this.replicas.get(owner) ?? [])].map((key) => this.watchedTerminal(key)),
    );
    let localName: string | undefined;
    if (selector && selector !== "@helpers") {
      const catalog = await this.machineCatalog(source);
      localName = catalog.local.name;
      if (selector !== localName && !catalog.machines.some((machine) => machine.name === selector))
        throw failure(
          "HERDR_UNKNOWN_MACHINE",
          source,
          "That machine is not in the initiating App's registry.",
        );
      if (selector === localName && catalog.machines.some((machine) => machine.name === selector))
        throw failure(
          "HERDR_AMBIGUOUS_ADDRESS",
          source,
          "This name identifies more than one machine.",
        );
    }
    if (!source.startsWith("herdr:@machine/") && /^t[a-zA-Z0-9]+$/u.test(selector))
      this.assertUnambiguousMachine(source, selector, agents);
    const recipients = agents.filter(
      (agent) =>
        agent.terminal !== own.terminal &&
        (!selector ||
          (selector === "@helpers"
            ? [...helpers].some(
                (helper) =>
                  sameTerminal(agent.terminal, helper) &&
                  agents.filter((item) => sameTerminal(item.terminal, helper)).length === 1,
              )
            : agent.terminal.startsWith(`${selector}/`) ||
              (selector === localName && !agent.terminal.includes("/")))),
    );
    const tagged = hcTag(senderOf(own.terminal, own.name), message);
    const results: BroadcastOutcome[] = [];
    if (selector === "@helpers") {
      for (const helper of helpers) {
        if (agents.filter((agent) => sameTerminal(agent.terminal, helper)).length > 1)
          results.push({
            terminal: helper,
            outcome: "refused",
            reason: "The helper address matches more than one listed agent.",
          });
      }
    }
    for (const agent of recipients) {
      const target = `herdr:${agent.terminal}`;
      let identity: Inspection;
      try {
        identity = await this.inspect(target, true, receipts);
      } catch (error) {
        results.push({
          terminal: agent.terminal,
          outcome: "refused",
          reason: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      if (selector === "@helpers") {
        try {
          const ownership = await this.command<{ owner?: { session?: string } | null } | null>(
            "agent.ownership",
            {
              action: "read",
              terminal: agent.terminal,
              expected: { pid: identity.pid, session: identity.session },
            },
            target,
          );
          if (
            ownership?.owner?.session !== owner ||
            ![...helpers].some((helper) => sameTerminal(agent.terminal, helper))
          )
            throw new Error("This agent is no longer owned by the sending session.");
        } catch (error) {
          results.push({
            terminal: agent.terminal,
            outcome: "refused",
            reason: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
      }
      if (this.owner() !== owner) {
        results.push({
          terminal: agent.terminal,
          outcome: "refused",
          reason: "The sending session changed before delivery.",
        });
        continue;
      }
      try {
        await this.deliver(
          target,
          agent.terminal,
          {
            terminal: agent.terminal,
            pid: identity.pid,
            session: identity.session,
            message: tagged,
          },
          receipts,
        );
        this.sends.set(`${owner}\0${agent.terminal}`, {
          at: Date.now(),
          pid: identity.pid,
          session: identity.session,
          replyHash: replyHashOf(identity),
        });
        for (const listener of this.activityListeners) listener(agent.terminal);
        results.push({ terminal: agent.terminal, outcome: "delivered" });
      } catch (error) {
        // Only a typed not-applied result proves that delivery was refused. An untyped
        // transport error can follow delivery, and its text may falsely claim otherwise.
        results.push({
          terminal: agent.terminal,
          outcome:
            error instanceof ResourceError && error.effect === "not-applied"
              ? "refused"
              : "unknown",
          ...(error instanceof ResourceError && { reason: error.message }),
        });
      }
    }
    return results;
  }
  /** End the agent read in this session and close its dedicated tab through Herdr's agent.remove. */
  async remove(source: string, receipts?: RecoveryReceipt[]): Promise<AgentExit | undefined> {
    const target = address(source);
    if (!target || target.history)
      throw failure("UNSUPPORTED_OPERATION", source, "Delete herdr:<terminal> to close an agent.");
    this.refuseParked(source, target.terminal);
    const owner = this.owner();
    const mutation = await this.mutationIdentity(source, target.terminal).catch(
      async (error: unknown) => {
        // An exited Pi has no identity left to verify; the follow recorded which one it was.
        if (error instanceof ResourceError && error.code !== "HERDR_AGENT_EXITED") throw error;
        const exited = await this.exitedHelper(source, target.terminal);
        if (!exited) throw error;
        return exited;
      },
    );
    // After a reload an exited helper is not watched until it is followed again, so there is no
    // identity for it yet. The App saying that it exited stands in for the read until then.
    const { terminal, identity, ended } = mutation.identity
      ? mutation
      : ((await this.exitedHelper(source, target.terminal)) ?? mutation);
    if (!identity)
      throw failure(
        "HERDR_READ_FIRST",
        source,
        `Read ${source} in this session before closing it.`,
      );
    await this.refuseLiveChildren(source, terminal, receipts, ended !== undefined);
    // Where nothing is left to close, ending the follow is the delete; the App would refuse the request.
    const result = finishedWithoutPi(ended)
      ? ended
      : await this.closeTerminal(source, { terminal, ...identity }, receipts);
    // The resource handler closes the follow (and persists its logical key).
    // Only unattached launch pins are cleaned up here.
    if (!this.watchedKey(target.terminal)) this.unadopt(target.terminal, owner);
    this.cursors.forget(owner, terminal);
    this.sends.delete(`${owner}\0${terminal}`);
    return result?.exit;
  }
  /** Have Herdr App end the terminal and close its tab. */
  private async closeTerminal(
    source: string,
    target: AgentIdentity & { terminal: string },
    receipts?: RecoveryReceipt[],
  ): Promise<{ exit?: AgentExit } | null> {
    try {
      return await this.command("agent.remove", target, source, null, receipts);
    } catch (error) {
      const refusal = await this.refusedRemoval(source, target.terminal, error);
      if (refusal) throw refusal;
      if (error instanceof ResourceError) throw error;
      const { reason } = appReply(error);
      // A bridge that does not know the command refuses it before reaching Herdr.
      if (/Unsupported Herdr bridge command/iu.test(reason))
        throw failure(
          "HERDR_DELETE_UNSUPPORTED",
          source,
          "Update Herdr App, then reload Pi to close agents.",
        );
      // A failure after the App started ending the terminal may have closed the agent already.
      throw failure("HERDR_DELETE_FAILED", source, reason, "unknown");
    }
  }
  /**
   * Closing an agent must not strand what it owns. An App too old to list descendants cannot tell,
   * and keeps the earlier behaviour.
   */
  private async refuseLiveChildren(
    source: string,
    terminal: string,
    receipts?: RecoveryReceipt[],
    exited = false,
  ): Promise<void> {
    let reply: DescendantsReply | undefined;
    try {
      reply = await this.descendants(terminal, source, receipts);
    } catch (error) {
      if (error instanceof ResourceError) throw error;
      // The App cannot inspect a terminal that ended with its Pi, and nothing runs in it.
      if (exited && error instanceof Error && error.message.startsWith(UNINSPECTABLE)) return;
      throw failure(
        "HERDR_DELETE_FAILED",
        source,
        `Could not list what ${terminal} owns, so nothing was closed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const live = reply ? blockers(reply) : [];
    if (!live.length) return;
    throw Object.assign(
      failure(
        "HERDR_DELETE_HAS_CHILDREN",
        source,
        `${terminal} still owns ${live.length} live ${live.length === 1 ? "agent" : "agents"}, so nothing was closed:\n${live.map(nodeLine).join("\n")}\nWrite to ${terminal} to let its children finish and close them, then delete it. If it cannot answer (hung, its Pi gone) and it is yours, delete herdr:${terminal}/subtree closes the whole subtree deepest first; read that address to preview it.`,
      ),
      { descendants: live },
    );
  }
  /**
   * Close an agent and everything it owns, deepest first, then the agent. Identities come from the App's
   * descendant list, never from inspecting the Pi, so a hung or dead target can be closed. A tamed
   * helper is released after its owner is closed; nothing below it is touched. The target is closed
   * only when everything under it is, so a failure never strands an agent whose owner is gone.
   */
  async removeSubtree(source: string, receipts?: RecoveryReceipt[]): Promise<SubtreeResult> {
    const terminal = subtreeAddress(source);
    if (!terminal)
      throw failure("UNSUPPORTED_OPERATION", source, "Delete herdr:<terminal>/subtree.");
    const owner = this.owner();
    const reply = await this.descendants(terminal, source, receipts);
    if (!reply?.target)
      throw failure(
        "HERDR_DELETE_UNSUPPORTED",
        source,
        "Update Herdr App, then reload Pi to close a subtree.",
      );
    const target = reply.target;
    // The owner, or anyone for an orphan whose owner is gone; an agent nobody owns is the user's, so it
    // needs the same read in this session as a plain delete.
    if (target.owner && !target.orphan && target.owner.session !== owner)
      throw failure(
        "HERDR_DELETE_NOT_OWNER",
        source,
        `${terminal} belongs to ${target.owner.terminal}. Only its owner closes its subtree.`,
      );
    // An agent whose Pi is gone, or whose terminal vanished, has no identity left to read (reading it
    // would only wait on a dead socket); what it owned is orphaned.
    const vanished = target.state === "finished" && target.pid === null;
    if (
      !target.owner &&
      !vanished &&
      !target.exited &&
      !(await this.identity(`herdr:${terminal}`, terminal))
    )
      throw failure(
        "HERDR_READ_FIRST",
        source,
        `Read herdr:${terminal} in this session before closing its subtree.`,
      );
    const own = await this.bridge()
      ?.origin?.()
      .catch(() => undefined);
    if (
      own?.terminal &&
      [target.terminal, ...reply.descendants.map((item) => item.terminal)].some((item) =>
        sameTerminal(item, own.terminal),
      )
    )
      throw failure(
        "HERDR_DELETE_SELF",
        source,
        "Your own terminal is in this subtree. Nothing was closed.",
      );
    const plan = cascadePlan(reply);
    // A tamed helper can only be released once its holder is closed, so a helper whose ownership cannot
    // be read now would be left an orphan: refuse before anything is closed.
    for (const item of plan.release) {
      // A helper whose Pi is gone has no ownership left to read or release.
      if (item.exited || item.pid === null || item.session === null) continue;
      try {
        await this.command(
          "agent.ownership",
          {
            action: "read",
            terminal: item.terminal,
            expected: { pid: item.pid, session: item.session },
          },
          `herdr:${item.terminal}`,
        );
      } catch (error) {
        throw failure(
          "HERDR_DELETE_FAILED",
          source,
          `Cannot read the ownership of ${item.terminal}, so nothing was closed: ${appReason(error instanceof Error ? error.message : String(error)) ?? "unknown error"}`,
        );
      }
    }
    const steps: SubtreeStep[] = [];
    const closed = new Set<string>();
    const failedAncestors = new Set<string>();
    const byTerminal = new Map(reply.descendants.map((item) => [item.terminal, item]));
    const forget = (closedTerminal: string) => {
      closed.add(closedTerminal);
      if (!this.watchedKey(closedTerminal)) this.unadopt(closedTerminal, owner);
      this.cursors.forget(owner, closedTerminal);
      this.sends.delete(`${owner}\0${closedTerminal}`);
    };
    const close = async (item: {
      terminal: string;
      name: string | null;
      pid: number | null;
      session: string | null;
    }): Promise<SubtreeStep> => {
      const base = { terminal: item.terminal, name: item.name };
      if (item.pid === null || item.session === null)
        return {
          ...base,
          action: "failed",
          reason: "No Pi identity is published for it yet.",
          effect: "not-applied",
        };
      try {
        await this.command(
          "agent.remove",
          { terminal: item.terminal, pid: item.pid, session: item.session },
          `herdr:${item.terminal}`,
          null,
          receipts,
        );
      } catch (error) {
        const refusal = await this.refusedRemoval(`herdr:${item.terminal}`, item.terminal, error);
        const { reason } = appReply(error);
        // Nothing to close: the App found no such terminal, or it vanished while being closed.
        if (
          refusal?.code === "HERDR_UNKNOWN_AGENT" ||
          (reason.startsWith("agent.remove: ") && reason.includes(NO_TERMINAL))
        ) {
          forget(item.terminal);
          return { ...base, action: "already-gone" };
        }
        const failed = refusal ?? (error instanceof ResourceError ? error : undefined);
        const text = refusal?.message ?? appReason(reason) ?? reason;
        return {
          ...base,
          action: "failed",
          ...(failed && { code: failed.code }),
          // The summary shows the code beside the reason, so the reason does not repeat it.
          reason: failed ? text.replace(`${failed.code}: `, "") : text,
          effect: failed?.effect === "not-applied" ? "not-applied" : "unknown",
        };
      }
      forget(item.terminal);
      return { ...base, action: "closed" };
    };
    for (const item of plan.close) {
      if (failedAncestors.has(item.terminal)) {
        steps.push({ terminal: item.terminal, name: item.name, action: "skipped" });
        continue;
      }
      const step = await close(item);
      steps.push(step);
      if (step.action === "failed") {
        // Everything above a node that stays open must stay open, or it would be orphaned.
        for (
          let parent = item.parent ? byTerminal.get(item.parent) : undefined, guard = 0;
          parent && guard <= byTerminal.size;
          parent = parent.parent ? byTerminal.get(parent.parent) : undefined, guard++
        )
          failedAncestors.add(parent.terminal);
        failedAncestors.add(target.terminal);
      }
    }
    let targetStep: SubtreeStep;
    if (failedAncestors.has(target.terminal))
      targetStep = { terminal: target.terminal, name: target.name, action: "skipped" };
    else if (target.state === "finished" && target.pid === null)
      targetStep = { terminal: target.terminal, name: target.name, action: "already-gone" };
    else targetStep = await close(target);
    steps.push(targetStep);
    const targetClosed = targetStep.action === "closed" || targetStep.action === "already-gone";
    for (const item of plan.release) {
      const base = { terminal: item.terminal, name: item.name };
      const holder = item.parent;
      const holderClosed =
        holder !== null &&
        (closed.has(holder) ||
          byTerminal.get(holder)?.state === "finished" ||
          (holder === target.terminal && targetClosed));
      if (item.exited) {
        // Nothing to release: only the shell its Pi left is running, and it stays for its user.
        steps.push({
          ...base,
          action: "already-gone",
          reason: "Its Pi exited; only a shell is left in its terminal.",
        });
        continue;
      }
      if (!holderClosed || item.pid === null || item.session === null) {
        steps.push({ ...base, action: "skipped" });
        continue;
      }
      const expected = { pid: item.pid, session: item.session };
      const itemSource = `herdr:${item.terminal}`;
      try {
        const current = await this.command<{ revision?: number } | null>(
          "agent.ownership",
          { action: "read", terminal: item.terminal, expected },
          itemSource,
        );
        await this.command(
          "agent.ownership",
          {
            action: "release",
            terminal: item.terminal,
            expected,
            ...(current?.revision !== undefined && { revision: current.revision }),
          },
          itemSource,
        );
        steps.push({ ...base, action: "released" });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        steps.push({
          ...base,
          action: "failed",
          reason: `${appReason(reason) ?? reason}. It is still running as an orphan of ${holder}; claim it with tame to take it over.`,
        });
      }
    }
    // A close never touches bookmarks; say how many remain. An old App has none to report.
    const kept = (await this.parkedQuietly()).length;
    return {
      target: target.terminal,
      steps,
      closed: [...closed],
      complete:
        targetClosed &&
        steps.every((step) => step.action !== "failed" && step.action !== "skipped"),
      ...(kept > 0 && { parkedKept: kept }),
    };
  }
}
export type SubtreeStep = {
  terminal: string;
  name: string | null;
  action: "closed" | "released" | "already-gone" | "failed" | "skipped";
  /** The error code of a failed close; absent when the bridge gave only a text. */
  code?: string;
  reason?: string;
  effect?: "not-applied" | "unknown";
};
export interface SubtreeResult {
  target: string;
  steps: SubtreeStep[];
  /** Every terminal that is gone now; the caller stops following them. */
  closed: string[];
  /** The target is closed and every step went through. */
  complete: boolean;
  /** How many parked bookmarks the App holds for the caller; closing never removes them. */
  parkedKept?: number;
}
/** What a cascade did: nothing happened only when every failed step says so. */
export function subtreeEffect(result: SubtreeResult): "applied" | "not-applied" | "unknown" {
  if (result.complete) return "applied";
  return result.steps.some(
    (step) =>
      step.action === "closed" ||
      step.action === "released" ||
      (step.action === "failed" && step.effect !== "not-applied"),
  )
    ? "unknown"
    : "not-applied";
}
export function subtreeSummary(result: SubtreeResult): string {
  const lines = result.steps.map(
    (step) =>
      `${step.action} ${step.terminal}${step.name && step.name !== step.terminal ? ` ${oneLine(step.name)}` : ""}${step.code ? ` ${step.code}` : ""}${step.reason ? `: ${oneLine(step.reason)}` : ""}`,
  );
  const kept = result.parkedKept
    ? `\n${result.parkedKept} parked ${result.parkedKept === 1 ? "bookmark" : "bookmarks"} kept`
    : "";
  return result.complete
    ? `Closed the subtree of ${result.target}:\n${lines.join("\n")}${kept}`
    : `The subtree of ${result.target} is not fully closed. Read herdr: before retrying:\n${lines.join("\n")}${kept}`;
}
export function historyText(items: HistoryItem[]): string {
  return items
    .map(
      (item) =>
        `${item.index + 1}: ${oneLine(item.at)} ${oneLine(item.kind)}${item.tool ? ` ${oneLine(item.tool)}` : ""}: ${oneLine(clean(item.text))}`,
    )
    .join("\n");
}
