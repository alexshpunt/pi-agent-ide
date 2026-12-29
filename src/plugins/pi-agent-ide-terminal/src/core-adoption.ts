import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { CoreRpcError } from "#src/plugins/pi-agent-ide-terminal/src/herdr-framed-client.ts";
import {
  HerdrTerminal,
  type CoreConnection,
  type HerdrShellLabel,
} from "#src/plugins/pi-agent-ide-terminal/src/core-terminal.ts";

const Label = Type.Object({
  version: Type.Literal(1),
  session: Type.String({ pattern: "^[0-9a-f]{12}$" }),
  agent: Type.String({ minLength: 1 }),
  tool: Type.Union([
    Type.Literal("bash"),
    Type.Literal("powershell"),
    // A terminal that version 1 started.
    Type.Literal("remote_powershell"),
  ]),
  background: Type.Boolean(),
  number: Type.Optional(Type.Integer({ minimum: 1 })),
  started: Type.String(),
  command: Type.String(),
  name: Type.Union([Type.String(), Type.Null()]),
  toolCallId: Type.Optional(Type.String()),
  parentToolCallId: Type.Optional(Type.String()),
});
const RecordSchema = Type.Object({
  address: Type.String({ minLength: 1 }),
  parent: Type.Union([Type.String(), Type.Null()]),
  state: Type.String(),
  labels: Type.Record(Type.String(), Type.String()),
  cwd: Type.String(),
  cols: Type.Integer({ minimum: 1 }),
  rows: Type.Integer({ minimum: 1 }),
  exit_code: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
  signal: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
  finished_ms: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
});
const List = Type.Object({ terminals: Type.Array(Type.Unknown()) });
const Read = Type.Object({ text: Type.String() });
const Attach = Type.Object({
  channel: Type.Integer({ minimum: 1 }),
  observer_input: Type.Literal(true),
  loss_notifications: Type.Literal(true),
  paint_end: Type.Literal(true),
  resize_notifications: Type.Literal(true),
  input_notifications: Type.Literal(true),
});

export type CoreTerminalRecord = Static<typeof RecordSchema>;
export interface AdoptionCandidate {
  record: CoreTerminalRecord;
  label: HerdrShellLabel;
}

/** Select only valid labels belonging to this Pi session and its exact Core parent. */
export async function listAdoptionCandidates(
  client: CoreConnection,
  parent: string,
  agent: string,
): Promise<AdoptionCandidate[]> {
  const result = await client.call("terminal.list", { all: true });
  if (!Value.Check(List, result)) throw new Error("Invalid Core terminal list");
  return result.terminals.flatMap((record) => {
    if (
      !Value.Check(RecordSchema, record) ||
      record.parent !== parent ||
      !["live", "finished"].includes(record.state)
    )
      return [];
    let label: unknown;
    try {
      label = JSON.parse(record.labels["pi.shell"] ?? "null");
    } catch {
      return [];
    }
    if (
      !Value.Check(Label, label) ||
      label.agent !== agent ||
      !Number.isFinite(Date.parse(label.started))
    )
      return [];
    const tool = label.tool === "remote_powershell" ? "powershell" : label.tool;
    return [{ record, label: { ...label, tool } }];
  });
}

/** Attach as a writable observer, or report a finish that raced the attach. */
export async function attachAdopted(
  client: CoreConnection,
  record: Pick<CoreTerminalRecord, "address" | "cols" | "rows">,
  parent: string,
): Promise<HerdrTerminal | undefined> {
  let result: unknown;
  try {
    result = await client.call("terminal.attach", {
      terminal: record.address,
      caller: parent,
      cols: record.cols,
      rows: record.rows,
      history: 2000,
      observe: true,
      observer_input: true,
      loss_notifications: true,
      paint_end: true,
      resize_notifications: true,
      input_rejections: true,
      input_notifications: true,
    });
  } catch (error) {
    if (error instanceof CoreRpcError && error.kind === "finished") return undefined;
    throw error;
  }
  if (!Value.Check(Attach, result))
    throw new Error("Core did not confirm the requested adoption stream");
  return new HerdrTerminal(client, record.address, result.channel);
}

/** Fetch the final state and retained output after a terminal finished. */
export async function readFinished(
  client: CoreConnection,
  address: string,
  parent: string,
): Promise<{ record: CoreTerminalRecord; text: string }> {
  const [record, output] = await Promise.all([
    client.call("terminal.get", { terminal: address, caller: parent }),
    client.call("terminal.read", { terminal: address, caller: parent, lines: 2000 }),
  ]);
  if (
    !Value.Check(RecordSchema, record) ||
    record.state !== "finished" ||
    !Value.Check(Read, output)
  )
    throw new Error("Invalid finished Core terminal");
  return { record, text: output.text };
}
