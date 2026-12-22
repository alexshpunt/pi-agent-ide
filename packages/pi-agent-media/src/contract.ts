/** Public contract of provider-independent media extraction. */
export type MediaGapReason =
  | "no audio track"
  | "no video track"
  | "end of file"
  | "budget"
  | "stream starts later"
  | "too short";

export interface MediaRequest {
  /** Local path or direct HTTP(S) URL. Relative paths resolve from the options cwd. */
  readonly source: string;
  /** Start on the original file timeline in seconds. */
  readonly startSeconds: number;
  /** Requested duration in seconds. */
  readonly durationSeconds: number;
  /** Sampling rate for frames. When omitted, extraction returns audio only. */
  readonly fps?: number;
}

export interface MediaFrame {
  readonly index: number;
  /** Sampling grid time on the original file timeline in seconds. */
  readonly sampleTimeSeconds: number;
  /** Real decoded frame PTS on the original file timeline in seconds. */
  readonly ptsSeconds: number;
  /** ptsSeconds - sampleTimeSeconds. */
  readonly ptsOffsetSeconds: number;
  readonly mediaType: "image/jpeg";
  readonly bytes: Uint8Array;
}

export interface MediaAudioClip {
  readonly mediaType: "audio/mpeg";
  readonly bytes: Uint8Array;
  /** Clip start on the original file timeline in seconds; always the requested start. */
  readonly startSeconds: number;
  /** Clip end on the original file timeline in seconds. */
  readonly endSeconds: number;
  readonly durationSeconds: number;
  /** First audible sample time on the file timeline; null when there are no samples. */
  readonly audibleStartSeconds: number | null;
  /** End of audible samples in the clip on the file timeline. */
  readonly audibleEndSeconds: number | null;
}

export interface MediaGap {
  readonly media: "frames" | "audio";
  readonly reason: MediaGapReason;
}

export interface MediaCoverage {
  /** What the caller asked for. */
  readonly requested: {
    readonly source: string;
    readonly startSeconds: number;
    readonly durationSeconds: number;
    readonly fps: number | null;
  };
  /** What was decoded, on the original file timeline. */
  readonly decoded: {
    readonly startSeconds: number | null;
    readonly endSeconds: number | null;
    readonly frameCount: number;
    readonly expectedFrameCount: number;
    /** Sampling rate used: the requested rate, or a lower one that fits `maxFrames`. */
    readonly fps: number | null;
    /** Length of the file, when the container reports it. */
    readonly fileSeconds: number | null;
    readonly audioSeconds: number;
    readonly audioStartSeconds: number | null;
    readonly audioEndSeconds: number | null;
  };
  /** Why requested media is absent or shorter than requested. Empty when complete. */
  readonly gaps: readonly MediaGap[];
}

export interface MediaExtraction {
  readonly request: MediaRequest;
  readonly frames: readonly MediaFrame[];
  readonly audio: MediaAudioClip | null;
  readonly coverage: MediaCoverage;
}

export interface MediaExtractionOptions {
  readonly cwd?: string;
  readonly signal?: AbortSignal;
  readonly maxDownloadBytes?: number;
  readonly maxDecodeTimeMs?: number;
  readonly maxOutputBytes?: number;
  readonly maxDurationSeconds?: number;
  /** Most frames to return. A longer interval is sampled at a lower rate so it stays covered. */
  readonly maxFrames?: number;
  /** Longest frame side in pixels (default 512). */
  readonly maxFrameEdge?: number;
  readonly downloadTimeoutMs?: number;
  readonly tempDirectory?: string;
  readonly ffmpegPath?: string;
  readonly ffprobePath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof globalThis.fetch;
}

export class MediaSourceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MediaSourceError";
  }
}

export class MediaToolMissingError extends Error {
  readonly program: string;

  constructor(program: string) {
    super(
      `${program} was not found. Install FFmpeg (it includes ${program}) and make sure ` +
        "ffmpeg and ffprobe are on PATH. Debian/Ubuntu: sudo apt install ffmpeg; " +
        "macOS: brew install ffmpeg; Windows: winget install Gyan.FFmpeg.",
    );
    this.name = "MediaToolMissingError";
    this.program = program;
  }
}

export class MediaDownloadLimitError extends Error {
  readonly limitBytes: number;

  constructor(limitBytes: number) {
    super(`Media download exceeds the limit of ${limitBytes} bytes`);
    this.name = "MediaDownloadLimitError";
    this.limitBytes = limitBytes;
  }
}

export class MediaDownloadTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`Media download timed out after ${timeoutMs}ms`);
    this.name = "MediaDownloadTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export class MediaDecodeTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`Media decoding exceeded the time budget of ${timeoutMs}ms`);
    this.name = "MediaDecodeTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export class MediaOutputLimitError extends Error {
  readonly limitBytes: number;

  constructor(limitBytes: number) {
    super(`Media output exceeds the limit of ${limitBytes} bytes`);
    this.name = "MediaOutputLimitError";
    this.limitBytes = limitBytes;
  }
}

export class MediaDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MediaDecodeError";
  }
}
