import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ResourceError } from "pi-agent-ide/api/resource";
import {
  ReadCursor,
  agentStatusOf,
  clean,
  oneLine,
  renderTimeline,
  replyHashOf,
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
  commandTracked?(
    name: string,
    args: Record<string, unknown>,
    options: { toolCallId: string | null },
  ): Promise<{ id: string; revision?: string; result: unknown }>;
}
export interface HistoryItem {
  index: number;
  at: string;
  kind: string;
  tool?: string;
  text: string;
}
export interface Agent {
  terminal: string;
  name?: string;
  status?: string;
  state?: string;
  exited?: boolean;
}
export function agentLine(agent: Agent): string {
  return `${agent.terminal} · ${oneLine(agent.name || agent.terminal)} · ${agentStatusOf(agent)}`;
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
export function address(source: string): { terminal: string; history: boolean } | undefined {
  if (!source.startsWith("herdr:")) return undefined;
  if (source === PROFILES)
    throw failure(
      "UNSUPPORTED_OPERATION",
      source,
      "herdr:profiles only lists the workflow profiles: read it. The user changes them in Herdr App's Workflow settings.",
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
/**
 * Mark `text` as sent by another agent, in the form `hc send` gives a message from a terminal process:
 * `<hc from="t7 reviewer">text</hc>`. `agent.send` and the launch tasks reach Pi through its own API,
 * not through herdr-core, so herdr-core never adds the tag and the receiver would not know the sender.
 */
export function hcTag(from: string | undefined, text: string): string {
  const sender = oneLine(from ?? "").replaceAll('"', "'");
  return sender ? `<hc from="${sender}">${text}</hc>` : text;
}
/** The sender line of an agent as `hc` writes it: its address, then its name when it has a distinct one. */
export const senderOf = (terminal: string, name?: string) => {
  const label = oneLine(name ?? "");
  return label && label !== terminal ? `${terminal} ${label}` : terminal;
};
/** How long Herdr may take to name this agent before its messages carry the bare terminal id. */
const SELF_LOOKUP_MS = 3000;
const SELF_TTL_MS = 60_000;
/** App refusals that mean the agent's Pi or session differs from the last read. */
const staleIdentity = /PID or session changed|stale|identity.*changed|No current Pi identity/iu;
export class HerdrService {
  readonly cursors = new ReadCursor();
  private readonly sends = new Map<
    string,
    { at: number; pid: number; session: string; replyHash?: string }
  >();
  private readonly replicas = new Map<string, Set<string>>();
  private readonly replicaPins = new Map<string, Map<string, string>>();
  private self: { terminal: string; sender: string; at: number } | undefined;
  constructor(
    private pi: Pick<ExtensionAPI, "events">,
    private owner: () => string,
    private env: Record<string, string | undefined> = process.env,
  ) {}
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
        this.self = { terminal: id, sender, at: Date.now() };
        return sender;
      }
    } catch {
      /* Tag with the terminal id alone; the receiver can still tell who wrote. */
    }
    return id;
  }
  /** `text` tagged with this agent as its sender. */
  async tagged(text: string): Promise<string> {
    return hcTag(await this.sender(), text);
  }
  async command<T>(
    name: string,
    args: Record<string, unknown>,
    source: string,
    tracked?: string | null,
    receipts?: RecoveryReceipt[],
  ): Promise<T> {
    let bridge: Bridge | undefined;
    this.pi.events.emit("herdr:bridge", {
      provide: (value: Bridge) => {
        bridge = value;
      },
    });
    if (!bridge || bridge.version !== 1)
      throw failure(
        "HERDR_UNAVAILABLE",
        source,
        "Run Pi in a Herdr terminal with a current Herdr App, then reload Pi.",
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
          const detail =
            reason === "queue"
              ? "The App request queue is full. Wait before retrying."
              : reason === "busy"
                ? "Concurrent writes kept the App request from being submitted. Wait before retrying."
                : "The App request was not submitted. Check the recovery guide before retrying.";
          throw Object.assign(failure("HERDR_NOT_SUBMITTED", source, detail), {
            reason: typeof reason === "string" ? reason : undefined,
          });
        }
        if (error.code === "HERDR_OUTCOME_UNKNOWN" && error.effect === "unknown")
          throw failure(
            "HERDR_OUTCOME_UNKNOWN",
            source,
            "The request's outcome is unknown. Inspect its effects before retrying a mutation.",
            "unknown",
          );
      }
      throw error;
    }
    if (result && typeof result === "object" && "error" in result)
      throw new Error(String(result.error));
    return result as T;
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
      return (
        (await this.list(true, receipts)).map(agentLine).join("\n") || "No Pi agents in Herdr."
      );
    if (source === PROFILES) return profilesText(await this.profiles(receipts));
    return this.render(await this.inspect(source, true, receipts), budget);
  }
  async inspect(
    source: string,
    tracked = false,
    receipts?: RecoveryReceipt[],
  ): Promise<Inspection> {
    const target = address(source);
    if (!target) throw failure("HERDR_INVALID_ADDRESS", source, "Use a Herdr agent address.");
    const value = await this.command<Partial<Inspection> | null>(
      "agent.inspect",
      { terminal: target.terminal },
      source,
      tracked ? null : undefined,
      receipts,
    );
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
    return value as Inspection;
  }
  /** Render an inspection as a read: advances the reply cursor and authorizes a later send. */
  render(value: Inspection, budget: number, includeReply = false): string {
    const owner = this.owner();
    const rendered = renderTimeline(
      value,
      budget,
      !includeReply && this.cursors.unchanged(owner, value),
    );
    // Never let a completed read from a replaced owner authorize the new session.
    if (owner === this.owner()) this.cursors.record(owner, value);
    return rendered;
  }
  /** True while a message this session sent may not have reached the idle agent yet. */
  sendPending(value: Inspection, graceMs: number, now = Date.now()): boolean {
    const key = `${this.owner()}\0${value.terminal}`,
      sent = this.sends.get(key);
    if (!sent) return false;
    if (
      now - sent.at > graceMs ||
      sent.pid !== value.pid ||
      sent.session !== value.session ||
      replyHashOf(value) !== sent.replyHash
    ) {
      this.sends.delete(key);
      return false;
    }
    return true;
  }
  /** Replicas this session started; it may message and close them without reading them first. */
  adopt(terminal: string): void {
    const owner = this.owner();
    let terminals = this.replicas.get(owner);
    if (!terminals) this.replicas.set(owner, (terminals = new Set()));
    terminals.add(terminal);
  }
  /** End the automatic authority granted to a followed helper. */
  unadopt(terminal: string, owner = this.owner()): void {
    const terminals = this.replicas.get(owner);
    for (const value of terminals ?? [])
      if (sameTerminal(value, terminal)) terminals?.delete(value);
    const pins = this.replicaPins.get(owner);
    for (const [key, value] of pins ?? []) {
      if (sameTerminal(key, terminal)) {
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
  /** A helper may message its current owner without granting authority to delete it. */
  private async ownerIdentity(
    source: string,
    terminal: string,
  ): Promise<{ pid: number; session: string } | undefined> {
    const session = this.owner();
    try {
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
      }>(
        "agent.ownership",
        { action: "read", terminal: origin.terminal, expected: { pid: origin.pid, session } },
        source,
      );
      const holder = ownership?.owner;
      if (!holder?.terminal || !holder.session || !sameTerminal(holder.terminal, terminal)) return;
      const target = await this.inspect(source);
      if (session !== this.owner() || target.session !== holder.session) return;
      return { pid: target.pid, session: target.session };
    } catch {
      // No ownership proof means the normal read-first rule still applies.
      return;
    }
  }
  /** Forget a recorded send once the agent was seen working on it. */
  acknowledge(terminal: string): void {
    this.sends.delete(`${this.owner()}\0${terminal}`);
  }
  async history(
    source: string,
    params: Record<string, unknown>,
    receipts?: RecoveryReceipt[],
  ): Promise<HistoryItem[]> {
    const target = address(source);
    if (!target) throw failure("HERDR_INVALID_ADDRESS", source, "Use a Herdr agent address.");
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
    const owner = this.owner(),
      identity =
        (await this.identity(source, target.terminal)) ??
        (await this.ownerIdentity(source, target.terminal));
    if (!identity)
      throw failure(
        "HERDR_READ_FIRST",
        source,
        `Read ${source} in this session before sending a message.`,
      );
    if (!message.trim())
      throw failure("HERDR_INVALID_MESSAGE", source, "Supply a non-empty message.");
    try {
      await this.command(
        "agent.send",
        { terminal: target.terminal, ...identity, message: await this.tagged(message) },
        source,
        null,
        receipts,
      );
      this.sends.set(`${owner}\0${target.terminal}`, {
        at: Date.now(),
        ...identity,
        replyHash: this.cursors.replyHash(owner, target.terminal),
      });
    } catch (error) {
      if (error instanceof ResourceError) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      if (staleIdentity.test(reason))
        throw failure(
          "HERDR_STALE_TARGET",
          source,
          `The agent in ${target.terminal} changed since your last read; read it again.`,
        );
      // App and IPC precondition refusals happen before delivery. Other transport failures may have applied.
      const refused =
        /waiting for the user|blocked|still starting|startup|before acting|cannot send.*self/iu.test(
          reason,
        );
      throw failure(
        refused ? "HERDR_SEND_REFUSED" : "HERDR_SEND_FAILED",
        source,
        reason,
        refused ? "not-applied" : "unknown",
      );
    }
  }
  private async machineCatalog(
    source: string,
  ): Promise<{ local: { name: string }; machines: { name: string }[] }> {
    let catalog: { local?: { name?: string }; machines?: { name?: string }[] };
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
    const helpers = this.replicas.get(owner) ?? new Set<string>();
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
          const ownership = await this.command<{ owner?: { session?: string } | null }>(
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
        await this.command(
          "agent.send",
          {
            terminal: agent.terminal,
            pid: identity.pid,
            session: identity.session,
            message: tagged,
          },
          target,
          null,
          receipts,
        );
        this.sends.set(`${owner}\0${agent.terminal}`, {
          at: Date.now(),
          pid: identity.pid,
          session: identity.session,
          replyHash: replyHashOf(identity),
        });
        results.push({ terminal: agent.terminal, outcome: "delivered" });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const refused =
          error instanceof ResourceError
            ? error.effect === "not-applied"
            : staleIdentity.test(reason) ||
              /waiting for the user|blocked|still starting|startup|before acting|cannot send.*self/iu.test(
                reason,
              );
        results.push({
          terminal: agent.terminal,
          outcome: refused ? "refused" : "unknown",
          reason,
        });
      }
    }
    return results;
  }
  /** End the agent read in this session and close its dedicated tab through Herdr's agent.remove. */
  async remove(source: string, receipts?: RecoveryReceipt[]): Promise<void> {
    const target = address(source);
    if (!target || target.history)
      throw failure("UNSUPPORTED_OPERATION", source, "Delete herdr:<terminal> to close an agent.");
    const owner = this.owner(),
      identity = await this.identity(source, target.terminal);
    if (!identity)
      throw failure(
        "HERDR_READ_FIRST",
        source,
        `Read ${source} in this session before closing it.`,
      );
    try {
      await this.command(
        "agent.remove",
        { terminal: target.terminal, ...identity },
        source,
        null,
        receipts,
      );
    } catch (error) {
      if (error instanceof ResourceError) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      // Agents see only the code, so each refusal the App makes before ending the terminal gets its own.
      if (staleIdentity.test(reason))
        throw failure(
          "HERDR_STALE_TARGET",
          source,
          `The agent in ${target.terminal} changed since your last read; read it again.`,
        );
      if (/calling Pi/iu.test(reason))
        throw failure("HERDR_DELETE_SELF", source, "Do not close your own terminal.");
      if (/single-pane tab/iu.test(reason)) throw failure("HERDR_DELETE_SPLIT_TAB", source, reason);
      // The App looks the terminal up before ending anything; a closed terminal fails here.
      if (reason.startsWith("Cannot inspect "))
        throw failure(
          "HERDR_UNKNOWN_AGENT",
          source,
          `No Pi agent at ${source}. Read herdr: for the current agents.`,
        );
      // An App older than this feature refuses the command in the bridge, before reaching Herdr.
      if (/Unsupported Herdr bridge command/iu.test(reason))
        throw failure(
          "HERDR_DELETE_UNSUPPORTED",
          source,
          "Update Herdr App, then reload Pi to close agents.",
        );
      // A failure after the App started ending the terminal may have closed the agent already.
      throw failure("HERDR_DELETE_FAILED", source, reason, "unknown");
    }
    this.cursors.forget(owner, target.terminal);
    this.sends.delete(`${owner}\0${target.terminal}`);
    const replicas = this.replicas.get(owner);
    for (const replica of replicas ?? [])
      if (sameTerminal(replica, target.terminal)) replicas?.delete(replica);
  }
}
export function historyText(items: HistoryItem[]): string {
  return items
    .map(
      (item) =>
        `${item.index + 1}: ${oneLine(item.at)} ${oneLine(item.kind)}${item.tool ? ` ${oneLine(item.tool)}` : ""}: ${oneLine(clean(item.text))}`,
    )
    .join("\n");
}
