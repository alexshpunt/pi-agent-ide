import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CoreEvents } from "./core-events.ts";
import {
  ATTENDANCE_ID_LABEL,
  ATTENDANCE_REQUEST_LABEL,
  WORKING_DOCUMENT_LABEL,
} from "./core-rpc.ts";
import type { HerdrService } from "./service.ts";
import { workingDocumentLine } from "./stop-notice.ts";
import { renderTimeline, type Inspection } from "./timeline.ts";

export const ATTENDANCE_ENTRY = "herdr-attendance";
export const WORKING_DOCUMENT_ENTRY = "herdr-working-document";
const PENDING_HANDOFF_ENTRY = "herdr-attendance-handoff";
const OWNER_TAG = /^\s*<hc\b[^>]*\bfrom="/u;
const RETRY_MS = 10_000;

/** A user typing in the helper's chat, as opposed to an owner/agent message or a self-wake. */
export function startsAttendance(event: { text: string; source: string }): boolean {
  if (event.source === "interactive") return true;
  if (event.source === "rpc") return !OWNER_TAG.test(event.text);
  return false;
}

/** An owner or another agent writing to the helper carries the sender tag at the start. */
export function isOwnerTaggedInput(text: string): boolean {
  return OWNER_TAG.test(text);
}

export function workingDocumentAddress(source: string): string | undefined {
  const match = /^herdr:(?:@terminal\/)?((?:[^\s/:#]+\/)?t[a-zA-Z0-9]+)\/working-document$/u.exec(
    source,
  );
  return match?.[1];
}

export interface AttendanceController {
  attended(): boolean;
  workingDocument(): string | undefined;
  setWorkingDocument(value: string): Promise<string>;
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

/**
 * Track when a helper is with the user, write attendance labels, and hand the helper back to
 * its owner when the user marks it as done. Helpers without an owner are never attended.
 */
export function registerAttendance(
  pi: ExtensionAPI,
  service: HerdrService,
  log: (line: string) => void = (line) => console.error(line),
): AttendanceController {
  const state: AttendanceState = { withUser: false };
  let context: ExtensionContext | undefined;
  let workingDoc: string | undefined;
  let events: CoreEvents | undefined;
  let pending: PendingHandoff[] = [];
  let flushingPending = false;
  let retryTimer: ReturnType<typeof setInterval> | undefined;
  let labelWrite: Promise<unknown> = Promise.resolve();
  let startPending: Promise<void> | undefined;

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

  const scheduleRetry = () => {
    if (retryTimer) return;
    retryTimer = setInterval(() => {
      void flushPending();
    }, RETRY_MS);
    retryTimer.unref();
  };

  const recordPending = (to: string, text: string) => {
    const id = randomUUID();
    pending.push({ id, to, text });
    pi.appendEntry(PENDING_HANDOFF_ENTRY, { id, to, text, status: "pending" });
    scheduleRetry();
  };

  const flushPending = async () => {
    if (flushingPending || !pending.length) return;
    flushingPending = true;
    try {
      for (const item of [...pending]) {
        if (!state.owner || item.to !== state.owner) continue;
        try {
          await service.send(item.to, item.text);
          pending = pending.filter((entry) => entry.id !== item.id);
          pi.appendEntry(PENDING_HANDOFF_ENTRY, { id: item.id, status: "delivered" });
        } catch {
          // Keep the handoff in the session and retry while this helper is alive.
        }
      }
    } finally {
      flushingPending = false;
      if (!pending.length && retryTimer) {
        clearInterval(retryTimer);
        retryTimer = undefined;
      }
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
    const pendingEntries = new Map<string, PendingHandoff & { status?: unknown }>();
    for (const entry of branch) {
      if (entry.type !== "custom" || entry.customType !== PENDING_HANDOFF_ENTRY) continue;
      const data = entry.data as {
        id?: unknown;
        to?: unknown;
        text?: unknown;
        status?: unknown;
      };
      if (typeof data.id !== "string") continue;
      if (data.status === "delivered") pendingEntries.delete(data.id);
      else if (typeof data.to === "string" && typeof data.text === "string")
        pendingEntries.set(data.id, {
          id: data.id,
          to: data.to,
          text: data.text,
          status: data.status,
        });
    }
    pending = [...pendingEntries.values()].map(({ id, to, text }) => ({ id, to, text }));
    if (pending.length) scheduleRetry();
  };

  const clearAttendanceLabels = () =>
    updateLabels({ [ATTENDANCE_ID_LABEL]: "", [ATTENDANCE_REQUEST_LABEL]: "" });

  const endAttendance = async () => {
    if (!state.withUser) return;
    state.withUser = false;
    state.token = undefined;
    state.owner = undefined;
    persistAttendance();
    await clearAttendanceLabels();
  };

  const restoreAttendance = async () => {
    const branch = context?.sessionManager.getBranch() ?? [];
    const saved = branch.findLast(
      (entry) => entry.type === "custom" && entry.customType === ATTENDANCE_ENTRY,
    );
    const data = saved?.type === "custom" ? (saved.data as Partial<AttendanceState>) : undefined;
    if (!data?.withUser || typeof data.token !== "string" || !data.token) {
      state.withUser = false;
      state.token = undefined;
      state.owner = undefined;
      return;
    }
    const owner = await service.ownerAddress().catch(() => undefined);
    if (!owner) {
      state.withUser = false;
      state.token = undefined;
      state.owner = undefined;
      persistAttendance();
      return;
    }
    state.withUser = true;
    state.token = data.token;
    state.owner = owner;
    await updateLabels({
      [ATTENDANCE_ID_LABEL]: state.token,
      [ATTENDANCE_REQUEST_LABEL]: "",
    });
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

  const markDone = async (token: string) => {
    if (!state.withUser || !state.token || state.token !== token) return;
    // Consume synchronously before any await so repeated label events cannot hand off twice.
    const owner = state.owner;
    state.withUser = false;
    state.token = undefined;
    persistAttendance();
    await clearAttendanceLabels();
    const currentOwner = await service.ownerAddress().catch(() => undefined);
    if (!owner || currentOwner !== owner) {
      state.owner = undefined;
      return;
    }
    let text: string;
    try {
      text = await buildHandoff();
    } catch (error) {
      text = `User marked ${service.terminalId ?? "helper"} as done.\n${
        error instanceof Error ? error.message : String(error)
      }`;
    }
    try {
      await service.send(owner, text);
    } catch (error) {
      log(
        `Herdr: could not deliver the Mark as done handoff to ${owner}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      recordPending(owner, text);
    }
  };

  const checkRequest = () => {
    if (!events) return;
    const request = events.labels[ATTENDANCE_REQUEST_LABEL]?.trim();
    if (!request) return;
    if (!state.withUser || !state.token || request !== state.token) {
      // A stale request from an earlier stretch is cleared without consuming anything.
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

  const startAttendance = async () => {
    if (state.withUser) return;
    let owner: string | undefined;
    try {
      owner = await service.ownerAddress();
    } catch {
      return;
    }
    if (!owner) return;
    const token = randomUUID();
    state.withUser = true;
    state.token = token;
    state.owner = owner;
    persistAttendance();
    await updateLabels({
      [ATTENDANCE_ID_LABEL]: token,
      [ATTENDANCE_REQUEST_LABEL]: "",
    });
    checkRequest();
  };

  pi.on("input", (event) => {
    if (isOwnerTaggedInput(event.text)) {
      if (state.withUser) void endAttendance();
      return;
    }
    if (!startsAttendance(event)) return;
    if (state.withUser) return;
    startPending ??= startAttendance().finally(() => {
      startPending = undefined;
    });
  });

  const restore = (ctx: ExtensionContext) => {
    context = ctx;
    restoreWorkingDocument();
    void restoreAttendance().then(() => flushPending());
  };
  pi.on("session_start", (_event, ctx) => restore(ctx));
  pi.on("session_tree", (_event, ctx) => restore(ctx));
  pi.on("session_shutdown", () => {
    if (retryTimer) clearInterval(retryTimer);
    retryTimer = undefined;
    events?.close();
    events = undefined;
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
    attended: () => state.withUser,
    workingDocument: () => workingDoc,
    async setWorkingDocument(value: string): Promise<string> {
      const path = value.trim();
      if (!path || /[\r\n]/u.test(path))
        throw new Error("Give a single-line working-document path.");
      workingDoc = path;
      persistWorkingDocument(path);
      await updateLabels({ [WORKING_DOCUMENT_LABEL]: path });
      return path;
    },
    async request(token: string): Promise<void> {
      if (state.withUser && state.token === token) await markDone(token);
    },
  };
}
