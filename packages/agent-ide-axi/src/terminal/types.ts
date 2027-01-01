import type { OutputWatch } from "#src/terminal/output-watches.ts";
import type { NewOutput } from "#src/terminal/tmux/new-output.ts";
import type { IPty } from "node-pty";
import type { Terminal } from "@xterm/headless";
import type { SshProcessChannel } from "#src/backend/ssh-channel.ts";
import type { HerdrShellLabel, CoreProcess } from "./core-terminal.ts";

export type TerminalWaitReason = "timeout" | "interactive" | "steering";
export type TerminalWaitOutcomeReason = TerminalWaitReason | "aborted";
export type TerminalCompletionReason = "timeout";

export type TerminalSessionStatus =
  | "running"
  | "completed"
  | "failed"
  | "stopping"
  | "stopped"
  | "cancelled"
  | "lost";

export interface ShellProfile {
  readonly executable: string;
  readonly displayName: string;
  readonly family: "posix" | "powershell" | "cmd";
  readonly commandArgs: (command: string) => readonly string[];
}

/** Real launch and visible execution identities; never reassigned by later shell interaction. */
export interface TerminalExecutionOrigin {
  readonly toolCallId: string;
  readonly parentToolCallId: string;
  readonly sessionId: string;
}
export interface TerminalSession {
  /** Assigned once by the launching tool; retained with the process across reload. */
  origin?: TerminalExecutionOrigin;
  /** Generated key for logs and internal bookkeeping. The agent never sees it. */
  readonly id: string;
  /** The number that the agent uses for a session without a name. */
  readonly number: number;
  /** The name that the agent chose. A later session can take it when this command ended. */
  name?: string;
  /** The name or the number. */
  source: string;
  readonly command: string;
  background: boolean;
  readonly cwd: string;
  readonly shell: ShellProfile;
  readonly startedAt: number;
  cols: number;
  rows: number;
  readonly fullOutputPath: string;
  readonly process?: IPty;
  readonly core?: {
    process: CoreProcess;
    label: HerdrShellLabel;
    /** Set while the connection to Core is away; settles when the terminal is back or lost. */
    reconnecting?: Promise<void>;
  };
  readonly herdrTerminal?: string;
  /** Remote channels never populate the native local process field. */
  readonly remote?: { readonly target: string; readonly process: SshProcessChannel };
  readonly screen: Terminal;
  status: TerminalSessionStatus;
  userInput?: boolean;
  stoppedByUser?: boolean;
  endedAt?: number;
  exitCode?: number;
  signal?: number;
  error?: string;
  /** Core dropped a part of the output, so the retained text has a gap. */
  outputLost?: true;
  output: string;
  outputStart: number;
  screenReady: Promise<void>;
  completion: Promise<TerminalSession>;
  resolveCompletion: (session: TerminalSession) => void;
  completionDelivered: boolean;
  /** Keep the one-time stale reminder state when this session survives a reload. */
  staleReminderDelivered: boolean;
  waitReason?: TerminalWaitReason;
  completionReason?: TerminalCompletionReason;
  lastActivityAt: number;
  /** The text that the agent did not wait for yet. */
  newOutput?: NewOutput;
  /** The output before this place is old for the agent. It counts from the start of the command. */
  knownOutputEnd?: number;
  /** The lines that wake the agent. */
  watch?: OutputWatch;
}

export interface TerminalSessionSnapshot {
  readonly herdrTerminal?: string;
  readonly origin?: TerminalExecutionOrigin;
  readonly id: string;
  readonly name?: string;
  readonly source: string;
  readonly command: string;
  readonly cwd: string;
  readonly shell: string;
  readonly shellFamily: ShellProfile["family"];
  readonly pid?: number;
  /** Remote identity is scoped to a target and must not grant local process/vision ownership. */
  readonly remote?: { readonly target: string; readonly pid: number; readonly identity?: string };
  readonly background: boolean;
  readonly status: TerminalSessionStatus;
  readonly userInput?: boolean;
  readonly stoppedByUser?: boolean;
  readonly waitReason?: TerminalWaitReason;
  readonly completionReason?: TerminalCompletionReason;
  readonly lastActivityAt: number;
  readonly idleMs: number;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly elapsedMs: number;
  readonly exitCode?: number;
  readonly signal?: number;
  readonly error?: string;
  readonly outputLost?: true;
  readonly output: string;
  readonly outputStart: number;
  readonly outputEnd: number;
  readonly truncated: boolean;
  readonly fullOutputPath: string;
  readonly cols: number;
  readonly rows: number;
}
