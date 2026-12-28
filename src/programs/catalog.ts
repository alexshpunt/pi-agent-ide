/** A program, or a group of programs that come together, that agents expect in Bash. */
export type ProgramId = "jq" | "ffmpeg" | "pdf" | "python";

export interface Program {
  readonly id: ProgramId;
  /** What a person sees during the installation. */
  readonly name: string;
  readonly commands: readonly string[];
  /** Other names that our installation adds. A machine can lack them. */
  readonly aliases?: readonly string[];
}

/** In the order of installation: the small and most used ones first. */
export const PROGRAMS: readonly Program[] = [
  { id: "jq", name: "jq", commands: ["jq"] },
  { id: "ffmpeg", name: "ffmpeg", commands: ["ffmpeg", "ffprobe"] },
  { id: "pdf", name: "PDF commands", commands: ["pdftotext", "pdftoppm", "pdfinfo"] },
  {
    id: "python",
    name: "Python with Pillow",
    commands: process.platform === "win32" ? ["python"] : ["python3"],
    aliases: process.platform === "win32" ? [] : ["python"],
  },
];

export interface LockedFile {
  readonly url: string;
  readonly sha256: string;
}

/** Either one file for each command, or packages of conda-forge as `path#sha256:checksum`. */
export type LockedProgram =
  | { readonly files: Readonly<Record<string, LockedFile>> }
  | { readonly packages: readonly string[] };

export interface PlatformLock {
  /** The installer of the packages. */
  readonly micromamba: LockedFile;
  readonly programs: Readonly<Record<ProgramId, LockedProgram>>;
}

/** The programs for each `platform-architecture`. */
export type ProgramLock = Readonly<Record<string, PlatformLock>>;
