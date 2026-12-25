import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CoreEvents } from "./core-events.ts";
import {
  ATTENDANCE_ID_LABEL,
  ATTENDANCE_REQUEST_LABEL,
  WORKING_DOCUMENT_LABEL,
} from "./core-rpc.ts";
import type { HerdrService } from "./service.ts";
import { logDiagnostic } from "pi-agent-ide/api/diagnostic-log";
import { ResourceError } from "pi-agent-ide/api/resource";
import { workingDocumentLine } from "./stop-notice.ts";
import { renderTimeline, type Inspection } from "./timeline.ts";

export const ATTENDANCE_ENTRY = "herdr-attendance";
export const WORKING_DOCUMENT_ENTRY = "herdr-working-document";
const PENDING_HANDOFF_ENTRY = "herdr-attendance-handoff";
const RETRY_MS = 10_000;
const OWNER_TAG = /^\s*<hc\b[^>]*\bfrom="([^"]*)"/u;
const HC_TAG = /^\s*<hc\b/u;

/** The terminal address in a leading `<hc from="...">` tag, without the sender's display name. */
export function ownerTagSender(text: string): string | undefined {
  const match = OWNER_TAG.exec(text);
  const from = match?.[1]?.trim();
  return from ? from.split(/\s+/u)[0] : undefined;
}

function terminalOf(value: string): string {
  return value
    .trim()
    .replace(/^herdr:/u, "")
    .replace(/^@terminal\//u, "")
    .replace(/\/history$/u, "");
}

function sameTerminal(a: string, b: string): boolean {
  const left = terminalOf(a);
  const right = terminalOf(b);
  return (
    left === right ||
    (!left.includes("/") && right.endsWith(`/${left}`)) ||
    (!right.includes("/") && left.endsWith(`/${right}`))
  );
}

/** True only when the leading sender tag is this helper's recorded owner. */
export function isOwnerInput(text: string, owner: string | undefined): boolean {
  const sender = ownerTagSender(text);
  return !!sender && !!owner && sameTerminal(sender, owner);
}

/** Compatibility helper for callers that only need to recognize a sender tag. */
export function isOwnerTaggedInput(text: string, owner?: string): boolean {
  if (owner !== undefined) return isOwnerInput(text, owner);
  return ownerTagSender(text) !== undefined;
}

/** A user typing in the helper's chat, not an agent/owner tagged message or a self-wake. */
export function startsAttendance(event: { text: string; source: string }): boolean {
  if (HC_TAG.test(event.text)) return false;
  return event.source === "interactive" || event.source === "rpc";
}

export function workingDocumentAddress(source: string): string | undefined {
  const match = /^herdr:(?:@terminal\/)?((?:[^\s/:#]+\/)?t[a-zA-Z0-9]+)\/working-document$/u.exec(
    source,
  );
  return match?.[1];
}

export interface WorkingDocumentResult {
  path: string;
  labelApplied: boolean;
}

export interface AttendanceController {
  attended(): boolean;
  workingDocument(): string | undefined;
  setWorkingDocument(value: string): Promise<WorkingDocumentResult>;
  /** Test hook: act on a request token as if Core reported it. */
  request(token: string): Promise<void>;
}

interface AttendanceState {
  withUser: boolean;
  token?: string;
  owner?: string;
}

interface PendingHandoff {
  id: string;
  to: string;
  text: string;
}

interface PendingHandoffEntry extends PendingHandoff {
  status?: unknown;
}

const retryableFailure = (error: unknown): boolean =>
  error instanceof ResourceError && error.effect === "not-applied";

/**
 * Track when a helper is with the user, write attendance labels, and hand the helper back to
 * its owner when the user marks it as done. Helpers without an owner are never attended.
 */
export function registerAttendance(
  pi: ExtensionAPI,
  service: HerdrService,
  log: (line: string) => void = logDiagnostic,
): AttendanceController {
  const state: AttendanceState = { withUser: false };
  let context: ExtensionContext | undefined;
  let workingDoc: string | undefined;
  let events: CoreEvents | undefined;
  let pending: PendingHandoff[] = [];
  let flushingPending = false;
  let retryTimer: ReturnType<typeof setInterval> | undefined;
  let labelWrite: Promise<unknown> = Promise.resolve();
  let pendingStart = false;
  let startGeneration = 0;
  let ownerLookup: Promise<string | undefined> | undefined;
  let restoring = false;
  let restoreGeneration = 0;
  let restored = false;
  const marking = new Map<string, Promise<void>>();

  const currentOwner = (): Promise<string | undefined> => {
    if (!ownerLookup) {
      ownerLookup = service
        .ownerAddress()
        .catch(() => undefined)
        .finally(() => {
          ownerLookup = undefined;
        });
    }
    return ownerLookup;
  };

  const updateLabels = (labels: Record<string, string>) => {
    const terminal = service.terminalId;
    if (!terminal) return Promise.resolve(false);
    const run = labelWrite
      .catch(() => undefined)
      .then(() => service.setCoreLabels(terminal, labels));
    labelWrite = run;
    return run;
  };

  const persistAttendance = () => {
    pi.appendEntry(ATTENDANCE_ENTRY, {
      withUser: state.withUser,
      ...(state.token && { token: state.token }),
      ...(state.owner && { owner: state.owner }),
    });
  };

  const persistWorkingDocument = (path: string) => {
    pi.appendEntry(WORKING_DOCUMENT_ENTRY, { path });
  };

  /** The owner will not get this handoff: the user, who marked the helper done, must know. */
  const reportLost = (line: string) => {
    log(line);
    if (context?.hasUI) context.ui.notify(line, "warning");
  };

  const scheduleRetry = () => {
    if (retryTimer) return;
    retryTimer = setInterval(() => {
      void flushPending();
    }, RETRY_MS);
    retryTimer.unref();
  };

  const recordPending = (to: string, text: string, id = randomUUID()) => {
    pending.push({ id, to, text });
    pi.appendEntry(PENDING_HANDOFF_ENTRY, { id, to, text, status: "pending" });
    scheduleRetry();
    return id;
  };

  const recordUnknown = (to: string, text: string, id = randomUUID()) => {
    // The transport may have submitted this message. Never retry it blindly; keep the
    // unresolved attempt in the session for inspection instead of replaying it.
    pi.appendEntry(PENDING_HANDOFF_ENTRY, { id, to, text, status: "unknown" });
  };

  /**
   * One attempt at the handoff. A read of the owner that the App calls stale is dropped: the next
   * attempt proves the owner by its session, so a restarted owner still gets the handoff.
   */
  const deliverHandoff = async (owner: string, text: string) => {
    try {
      await service.send(owner, text);
    } catch (error) {
      if (error instanceof ResourceError && error.code === "HERDR_STALE_TARGET")
        service.forgetRead(owner);
      throw error;
    }
  };

  const flushPending = async () => {
    if (flushingPending || !pending.length) return;
    flushingPending = true;
    try {
      for (const item of [...pending]) {
        try {
          // Pending items are only failures known not to have been submitted.
          await deliverHandoff(item.to, item.text);
          pending = pending.filter((entry) => entry.id !== item.id);
          pi.appendEntry(PENDING_HANDOFF_ENTRY, { id: item.id, status: "delivered" });
        } catch (error) {
          if (retryableFailure(error)) continue;
          // Delivery outcome is unknown: stop retrying and leave it for inspection.
          pending = pending.filter((entry) => entry.id !== item.id);
          pi.appendEntry(PENDING_HANDOFF_ENTRY, { id: item.id, status: "unknown" });
          reportLost(
            `Herdr: could not confirm delivery of the Mark as done handoff to ${item.to}; not retrying it.`,
          );
        }
      }
    } finally {
      flushingPending = false;
      if (!pending.length && retryTimer) {
        clearInterval(retryTimer);
        retryTimer = undefined;
      } else if (pending.length) scheduleRetry();
    }
  };

  const restoreWorkingDocument = () => {
    const branch = context?.sessionManager.getBranch() ?? [];
    const saved = branch.findLast(
      (entry) => entry.type === "custom" && entry.customType === WORKING_DOCUMENT_ENTRY,
    );
    const data = saved?.type === "custom" ? (saved.data as { path?: unknown }) : undefined;
    if (typeof data?.path === "string" && data.path.trim()) workingDoc = data.path.trim();
    const label = events?.labels[WORKING_DOCUMENT_LABEL]?.trim();
    if (label && label !== workingDoc) {
      workingDoc = label;
      persistWorkingDocument(label);
    }
    const pendingEntries = new Map<string, PendingHandoff>();
    for (const entry of branch) {
      if (entry.type !== "custom" || entry.customType !== PENDING_HANDOFF_ENTRY) continue;
      const data = entry.data as PendingHandoffEntry;
      if (typeof data.id !== "string") continue;
      if (data.status === "delivered" || data.status === "unknown") pendingEntries.delete(data.id);
      else if (typeof data.to === "string" && typeof data.text === "string")
        pendingEntries.set(data.id, { id: data.id, to: data.to, text: data.text });
    }
    pending = [...pendingEntries.values()];
    if (pending.length) void flushPending();
  };

  const clearAttendanceLabels = () =>
    updateLabels({ [ATTENDANCE_ID_LABEL]: "", [ATTENDANCE_REQUEST_LABEL]: "" });

  const invalidateAttendance = async () => {
    if (!state.withUser && !state.token && !state.owner) return;
    state.withUser = false;
    state.token = undefined;
    state.owner = undefined;
    persistAttendance();
    await clearAttendanceLabels();
  };

  const endAttendance = async () => {
    if (!state.withUser) return;
    await invalidateAttendance();
  };

  const restoreAttendance = async (generation: number) => {
    const branch = context?.sessionManager.getBranch() ?? [];
    const saved = branch.findLast(
      (entry) => entry.type === "custom" && entry.customType === ATTENDANCE_ENTRY,
    );
    const data = saved?.type === "custom" ? (saved.data as Partial<AttendanceState>) : undefined;
    if (!data?.withUser || typeof data.token !== "string" || !data.token || !data.owner) {
      if (data?.withUser) {
        state.withUser = true;
        state.token = data.token;
        state.owner = data.owner;
        await invalidateAttendance();
      } else {
        state.withUser = false;
        state.token = undefined;
        state.owner = undefined;
      }
      return;
    }
    const owner = await currentOwner();
    if (generation !== restoreGeneration) return;
    if (!owner || owner !== data.owner) {
      // A saved stretch belongs to its original owner; ownership transfer invalidates it.
      state.withUser = true;
      state.token = data.token;
      state.owner = data.owner;
      await invalidateAttendance();
      return;
    }
    state.withUser = true;
    state.token = data.token;
    state.owner = owner;
    // Keep a valid request already present in Core; checkRequest will consume it after restore.
    await updateLabels({ [ATTENDANCE_ID_LABEL]: data.token });
    if (generation !== restoreGeneration) return;
    checkRequest();
  };

  const inspectSelf = async (): Promise<{ value?: Inspection; address?: string }> => {
    const terminal = await service.selfAddress().catch(() => undefined);
    const source = `herdr:${terminal ?? service.terminalId ?? "helper"}`;
    try {
      return { value: await service.inspect(source), address: source };
    } catch {
      return { address: source };
    }
  };

  const buildHandoff = async (): Promise<string> => {
    const { value, address } = await inspectSelf();
    const doc = workingDoc || value?.inspection.workingDocument?.trim();
    const name =
      value?.name ||
      (await service.selfName().catch(() => undefined)) ||
      service.terminalId ||
      address;
    const lines = [`User marked ${name} as done.`];
    if (value) {
      const enriched: Inspection = {
        ...value,
        inspection: {
          ...value.inspection,
          withUser: false,
          ...(doc && { workingDocument: doc }),
        },
      };
      const timeline = renderTimeline(enriched, 3000);
      lines.push(timeline);
      if (doc && !timeline.includes(doc)) {
        const note = workingDocumentLine(doc);
        if (note) lines.push(note);
      }
    } else {
      lines.push(`Helper: ${address}`);
      const note = workingDocumentLine(doc);
      if (note) lines.push(note);
    }
    return lines.join("\n\n");
  };

  const sendHandoff = async (owner: string, text: string) => {
    try {
      await deliverHandoff(owner, text);
    } catch (error) {
      const failure = `Herdr: could not deliver the Mark as done handoff to ${owner}: ${
        error instanceof Error ? error.message : String(error)
      }`;
      if (retryableFailure(error)) {
        log(failure);
        recordPending(owner, text);
      } else {
        reportLost(failure);
        recordUnknown(owner, text);
      }
    }
  };

  const markDone = async (token: string): Promise<void> => {
    if (marking.has(token)) return marking.get(token);
    if (!state.withUser || !state.token || state.token !== token) return;
    const task = (async () => {
      const owner = state.owner;
      const current = await currentOwner();
      // Validate ownership and the current stretch before consuming the request.
      if (!state.withUser || state.token !== token) return;
      if (!current) return;
      if (!owner || current !== owner) {
        await invalidateAttendance();
        return;
      }
      state.withUser = false;
      state.token = undefined;
      state.owner = undefined;
      persistAttendance();
      await clearAttendanceLabels();
      let text: string;
      try {
        text = await buildHandoff();
      } catch (error) {
        text = `User marked ${service.terminalId ?? "helper"} as done.\n${
          error instanceof Error ? error.message : String(error)
        }`;
      }
      await sendHandoff(current, text);
    })().finally(() => {
      marking.delete(token);
    });
    marking.set(token, task);
    return task;
  };

  const checkRequest = () => {
    if (!events || restoring) return;
    const request = events.labels[ATTENDANCE_REQUEST_LABEL]?.trim();
    if (!request) return;
    if (!state.withUser || !state.token) {
      if (!restored) return;
      void updateLabels({ [ATTENDANCE_REQUEST_LABEL]: "" });
      return;
    }
    if (request !== state.token) {
      void updateLabels({ [ATTENDANCE_REQUEST_LABEL]: "" });
      return;
    }
    void markDone(request);
  };

  const syncWorkingDocument = () => {
    const label = events?.labels[WORKING_DOCUMENT_LABEL]?.trim();
    if (!label || label === workingDoc) return;
    workingDoc = label;
    persistWorkingDocument(label);
  };

  const startAttendance = async (generation: number) => {
    const owner = await currentOwner();
    // Let an owner message that arrived while ownership was resolving cancel this start first.
    await Promise.resolve();
    if (generation !== startGeneration || !pendingStart || state.withUser) return;
    if (!owner) {
      pendingStart = false;
      return;
    }
    const token = randomUUID();
    pendingStart = false;
    state.withUser = true;
    state.token = token;
    state.owner = owner;
    persistAttendance();
    await updateLabels({
      [ATTENDANCE_ID_LABEL]: token,
      [ATTENDANCE_REQUEST_LABEL]: "",
    });
    if (generation !== startGeneration || state.token !== token) {
      await endAttendance();
      return;
    }
    checkRequest();
  };

  const cancelPendingStart = () => {
    startGeneration++;
    pendingStart = false;
  };

  const handleTaggedInput = (text: string) => {
    const sender = ownerTagSender(text);
    if (!sender) return;
    void (async () => {
      const owner = await currentOwner();
      if (!owner || !sameTerminal(sender, owner)) return;
      cancelPendingStart();
      if (state.withUser) await endAttendance();
    })();
  };

  pi.on("input", (event) => {
    if (ownerTagSender(event.text)) {
      handleTaggedInput(event.text);
      return;
    }
    if (!startsAttendance(event)) return;
    if (state.withUser || pendingStart) return;
    pendingStart = true;
    const generation = ++startGeneration;
    void startAttendance(generation);
  });

  const restore = (ctx: ExtensionContext) => {
    context = ctx;
    restoreWorkingDocument();
    const generation = ++restoreGeneration;
    restoring = true;
    void restoreAttendance(generation)
      .catch(() => undefined)
      .then(() => {
        if (generation !== restoreGeneration) return;
        restoring = false;
        restored = true;
        checkRequest();
      });
  };
  pi.on("session_start", (_event, ctx) => restore(ctx));
  pi.on("session_tree", (_event, ctx) => restore(ctx));
  pi.on("session_shutdown", () => {
    if (retryTimer) clearInterval(retryTimer);
    retryTimer = undefined;
    events?.close();
    events = undefined;
    cancelPendingStart();
    if (state.withUser) void clearAttendanceLabels();
  });

  const endpoint = service.coreEndpoint;
  const terminal = service.terminalId;
  if (endpoint && terminal) {
    events = new CoreEvents(endpoint, terminal);
    events.onChange(() => {
      syncWorkingDocument();
      checkRequest();
    });
  }

  return {
    attended: () => state.withUser || pendingStart,
    workingDocument: () => workingDoc,
    async setWorkingDocument(value: string): Promise<WorkingDocumentResult> {
      const path = value.trim();
      if (!path || /[\r\n]/u.test(path))
        throw new Error("Give a single-line working-document path.");
      workingDoc = path;
      persistWorkingDocument(path);
      const labelApplied = await updateLabels({ [WORKING_DOCUMENT_LABEL]: path });
      return { path, labelApplied };
    },
    async request(token: string): Promise<void> {
      if (state.withUser && state.token === token) await markDone(token);
    },
  };
}
