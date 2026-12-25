import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { ResourceError } from "pi-agent-ide/api/resource";
import {
  address,
  failure,
  parkFailure,
  parkRefusal,
  parkUnsupported,
  type ParkTarget,
  type RecoveryReceipt,
} from "./service.ts";
import { helperPlacement, parkingGuidance, steerHelperGuidance } from "./helper-guidance.ts";
import { selectParked, type ParkedRelation } from "./parked.ts";
import type { HelperKind, ReplicaDetails, ReplicaWatcher } from "./replicate.ts";
import { exitReason, oneLine, type AgentExit } from "./timeline.ts";

export interface ParkDetails {
  kind: "herdr-park";
  bookmark: string;
  name: string;
  owner: string;
  terminal: string;
  relation?: ParkedRelation;
  session?: string;
  sessionFile?: string;
  /** The terminal was parked before; this call changed nothing. */
  repeated?: boolean;
  exit?: AgentExit;
  herdrReceipts?: RecoveryReceipt[];
}

/** The result of `restore`: a launch, plus the bookmark it consumed. */
export interface RestoreDetails extends ReplicaDetails {
  kind: HelperKind;
  outcome: "restored";
  bookmark: string;
  sessionFile?: string;
  /** False while the new Pi has not published its label yet; the follow's startup watch covers it. */
  confirmed: boolean;
}

const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What a failed park or restore tells the agent: a refusal as its own code, anything else as unknown. */
function parkError(error: unknown, source: string, unknownAdvice: string): Error {
  const refused = parkRefusal(error, source);
  if (refused) return refused;
  if (error instanceof ResourceError)
    return error.code === "HERDR_OUTCOME_UNKNOWN"
      ? failure("HERDR_OUTCOME_UNKNOWN", source, unknownAdvice, "unknown")
      : error;
  const reason = messageOf(error);
  if (/Unsupported Herdr bridge command/iu.test(reason)) return parkUnsupported(source);
  return failure("HERDR_PARK_FAILED", source, `${reason}. ${unknownAdvice}`, "unknown");
}

/** Register `park` and `restore`; a restored helper is followed by the same watcher as a launched one. */
export function registerPark(pi: ExtensionAPI, watcher: ReplicaWatcher, owner: () => string): void {
  const service = watcher.service;
  pi.registerTool({
    name: "park",
    label: "Park",
    description:
      "Use park to close your own idle sub-agent or replica for good and keep a bookmark of its session, so restore can bring it back later.",
    promptSnippet: "Close an idle helper and keep a bookmark to restore it later.",
    promptGuidelines: [
      "Use park for a helper of yours that has nothing open and may be needed again, such as a standing project manager between requests; use delete for one you are done with.",
      parkingGuidance,
    ],
    parameters: Type.Object(
      {
        terminal: Type.String({
          minLength: 1,
          description: "Address of your idle sub-agent or replica, such as herdr:workstation/t7.",
        }),
      },
      { additionalProperties: false },
    ),
    renderCall(args, theme) {
      return new Text(
        `${theme.fg("toolTitle", theme.bold("park"))} ${theme.fg("muted", oneLine(args.terminal))}`,
        0,
        0,
      );
    },
    async execute(toolCallId, params) {
      const input = params.terminal.trim();
      const source = input.startsWith("herdr:") ? input : `herdr:${input}`;
      const target = address(source);
      if (!target || target.history)
        throw failure("HERDR_INVALID_ADDRESS", source, "Park herdr:<terminal> of your helper.");
      const session = owner();
      const known = service.parkedMark(target.terminal);
      if (known)
        return parkResult(
          {
            kind: "herdr-park",
            ...known,
            bookmark: known.bookmark,
            owner: session,
            terminal: target.terminal,
            repeated: true,
          },
          source,
        );
      const receipts: RecoveryReceipt[] = [];
      const unknownAdvice = `Parking ${source} is unconfirmed. Read herdr: to check; a Parked line for it means it worked, a running agent means it did not. Calling park again for the same agent is safe.`;
      let resolved: ParkTarget;
      try {
        resolved = await service.parkTarget(source);
      } catch (error) {
        if (error instanceof ResourceError) throw error;
        // The terminal may be gone because an earlier park went through; repeat it with the follow's identity.
        const followed = watcher.followIdentity(target.terminal);
        if (!followed) {
          if (/Cannot inspect /u.test(messageOf(error)))
            throw failure(
              "HERDR_UNKNOWN_AGENT",
              source,
              `No Pi agent at ${source}. Read herdr: for the current agents.`,
            );
          throw error;
        }
        resolved = followed;
      }
      let reply: unknown;
      try {
        reply = await service.command(
          "agent.park",
          {
            terminal: resolved.terminal,
            pid: resolved.pid,
            session: resolved.session,
            revision: resolved.revision,
          },
          source,
          toolCallId,
          receipts,
        );
      } catch (error) {
        throw (
          (await service.refusedBeforeDispatch(source, error)) ??
          parkError(error, source, unknownAdvice)
        );
      }
      const result = object(reply);
      const bookmark = text(result?.bookmark);
      const name = text(result?.name);
      if (result?.outcome !== "parked" || !bookmark || !name)
        throw failure(
          "HERDR_INVALID_REPLY",
          source,
          `Herdr did not confirm the park. ${unknownAdvice}`,
          "unknown",
        );
      // No stop notice or idle reminder for it any more, and a later read of its old address says so.
      watcher.closed(target.terminal, { bookmark, name, terminal: resolved.terminal });
      const exit = object(result.exit) as AgentExit | undefined;
      return parkResult(
        {
          kind: "herdr-park",
          bookmark,
          name,
          owner: session,
          terminal: resolved.terminal,
          ...(result.relation === "replica" || result.relation === "subagent"
            ? { relation: result.relation }
            : {}),
          ...(text(result.session) && { session: text(result.session) }),
          ...(text(result.sessionFile) && { sessionFile: text(result.sessionFile) }),
          ...(result.repeated === true && { repeated: true }),
          ...(exit && { exit }),
          herdrReceipts: receipts,
        },
        source,
      );
    },
  });

  pi.registerTool({
    name: "restore",
    label: "Restore",
    description:
      "Use restore to bring a parked helper back on its own session. It is followed like a fresh helper and sends its stops here again.",
    promptSnippet: "Bring a parked helper back on its own session.",
    promptGuidelines: [
      "Read herdr: for your parked helpers (the Parked section) and restore one by its id or name when you have a new request for it; message gives it that request.",
      steerHelperGuidance,
    ],
    parameters: Type.Object(
      {
        bookmark: Type.String({
          minLength: 1,
          description: "Id or name of the parked helper, as the Parked section of herdr: lists it.",
        }),
        message: Type.Optional(
          Type.String({
            minLength: 1,
            description: "The first request for the restored helper. Omit it to restore it idle.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    renderCall(args, theme) {
      return new Text(
        `${theme.fg("toolTitle", theme.bold("restore"))} ${theme.fg("muted", oneLine(args.bookmark))}`,
        0,
        0,
      );
    },
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      const source = "herdr:";
      if (params.message !== undefined && !params.message.trim())
        throw failure("HERDR_INVALID_MESSAGE", source, "Supply a non-empty message, or omit it.");
      const items = await service.parked(source);
      if (!items) throw parkUnsupported(source);
      const matches = selectParked(items, params.bookmark.trim());
      if (matches.length !== 1)
        throw parkFailure("HERDR_PARK_UNKNOWN", source, {
          id: params.bookmark,
          ...(matches.length > 1 && { matches: matches.map((entry) => entry.id) }),
        });
      const bookmark = matches[0];
      const receipts: RecoveryReceipt[] = [];
      const unknownAdvice = `Restoring ${bookmark.name} is unconfirmed. Read herdr: for it. Calling restore again for the same bookmark is safe: it reuses its request key and starts no duplicate.`;
      const since = Date.now();
      let reply: unknown;
      try {
        reply = await service.command(
          "agent.restore",
          {
            id: bookmark.id,
            // A retry after an interruption must reuse this key; the App tags the message with the sender.
            requestId: `restore-${bookmark.id}`,
            ...(params.message === undefined ? {} : { message: params.message }),
          },
          source,
          toolCallId,
          receipts,
        );
      } catch (error) {
        throw (
          (await service.refusedBeforeDispatch(source, error)) ??
          parkError(error, source, unknownAdvice)
        );
      }
      const result = object(reply);
      const terminal = text(result?.terminal);
      if (result?.outcome === "unknown" && terminal) {
        const target = `herdr:${terminal}`;
        throw failure(
          "HERDR_OUTCOME_UNKNOWN",
          target,
          `The restore in ${target} is unconfirmed. Read it and use tame to follow it; do not retry before checking.`,
          "unknown",
        );
      }
      if (result?.outcome !== "restored" || !terminal)
        throw failure(
          "HERDR_INVALID_REPLY",
          source,
          `Herdr did not confirm the restore. ${unknownAdvice}`,
          "unknown",
        );
      const kind: HelperKind =
        result.relation === "replica" || result.relation === "subagent"
          ? result.relation
          : bookmark.relation;
      const name = text(result.name) ?? bookmark.name;
      const confirmed = result.confirmed !== false;
      const details: RestoreDetails = {
        terminal,
        name,
        owner: owner(),
        since,
        kind,
        outcome: "restored",
        bookmark: bookmark.id,
        confirmed,
        herdrReceipts: receipts,
        ...(text(result.session) && { session: text(result.session) }),
        ...(text(result.sessionFile) && { sessionFile: text(result.sessionFile) }),
        ...(text(result.space) && { space: text(result.space) }),
        ...(text(result.tab) && { tab: text(result.tab) }),
      };
      service.adopt(terminal);
      service.unmarkParked(bookmark.id);
      watcher.follow({ terminal, name, kind, since, restored: false }, ctx.cwd);
      const waiting = confirmed
        ? ""
        : " Its Pi has not published its label yet; you hear when it stops, or when it does not start.";
      return {
        content: [
          {
            type: "text",
            text: `Restored ${name} (${bookmark.id}) in herdr:${terminal}, on its own session, ${helperPlacement(details)}.${waiting} Each time it stops, its timeline arrives here as a message. ${steerHelperGuidance} ${parkingGuidance}`,
          },
        ],
        details,
      };
    },
  });
}

function parkResult(details: ParkDetails, source: string) {
  const again = details.repeated ? " It was already parked." : "";
  const how = exitReason(details.exit);
  return {
    content: [
      {
        type: "text" as const,
        text: `Parked ${details.name} (${source}) as ${details.bookmark}.${again} Its Pi and tab are closed${how ? ` (${how})` : ""}; its session is kept, and no stop notices or reminders arrive for it. Restore it with restore({bookmark: "${details.bookmark}"}); herdr: lists your parked helpers.`,
      },
    ],
    details,
  };
}
