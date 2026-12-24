// Which old operations the GraphQL API serves, and whether it serves them before the old ones.
import { customers } from "./kinds/customers.ts";
import { documents } from "./kinds/documents.ts";
import { inbox } from "./kinds/inbox.ts";
import { initiatives } from "./kinds/initiatives.ts";
import { projects } from "./kinds/projects.ts";
import { releases } from "./kinds/releases.ts";
import { teams } from "./kinds/teams.ts";
import { workspace } from "./kinds/workspace.ts";
import type { InputRecord } from "#axi/types.ts";
import { READS as ISSUE_READS, UNPROVEN_READS, type ReadHandler } from "./reads.ts";
import {
  LAST_RESORT_WRITES,
  UNPROVEN_WRITES,
  WRITES as ISSUE_WRITES,
  type WriteHandler,
} from "./writes.ts";

export interface Kind {
  reads?: Record<string, ReadHandler>;
  /** The old operation first: no object exists to compare the reply with. */
  lastResortReads?: Record<string, ReadHandler>;
  writes?: Record<string, WriteHandler>;
  /** The old operation first: the write could not be proven without changing real objects. */
  lastResortWrites?: Record<string, WriteHandler>;
  /** Inputs of a `reads` or `writes` operation that make this one call "old first". */
  unproven?: Record<string, (input: InputRecord) => boolean>;
}

const issues: Kind = {
  reads: ISSUE_READS as Record<string, ReadHandler>,
  writes: ISSUE_WRITES as Record<string, WriteHandler>,
  lastResortWrites: LAST_RESORT_WRITES as Record<string, WriteHandler>,
  unproven: { ...UNPROVEN_READS, ...UNPROVEN_WRITES },
};

const KINDS: readonly Kind[] = [
  issues,
  projects,
  initiatives,
  documents,
  teams,
  releases,
  customers,
  inbox,
  workspace,
];

function merged<K extends keyof Kind>(key: K): Readonly<Partial<NonNullable<Kind[K]>>> {
  const parts = KINDS.map((kind) => kind[key] ?? {});
  return Object.assign({}, ...parts) as Partial<NonNullable<Kind[K]>>;
}

export const READS = merged("reads");
export const LAST_RESORT_READS = merged("lastResortReads");
export const WRITES = merged("writes");
export const LAST_RESORT = merged("lastResortWrites");
export const UNPROVEN = merged("unproven");
