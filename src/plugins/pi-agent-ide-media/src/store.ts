/** Media of one listen or watch call. It lives only in memory; the session keeps the text receipt. */
export interface ClipMedia {
  readonly frames: readonly { readonly seconds: number; readonly dataUrl: string }[];
  readonly audio: { readonly startSeconds: number; readonly dataUrl: string } | null;
}

export interface NewClip {
  /** Provider call ID of the tool result that carries the media. */
  readonly callId: string;
  /** Receipt shown before the media when a script made the call, so several calls stay apart. */
  readonly label: string | null;
  readonly media: ClipMedia;
}

export interface Clip {
  readonly callId: string;
  readonly label: string | null;
  /** Null once the bytes were dropped; `droppedNote` then tells the model why. */
  media: ClipMedia | null;
  droppedNote: string | null;
  /** Part of a provider request that succeeded. */
  confirmed: boolean;
  /** Part of the last provider request. */
  inRequest: boolean;
  /** Added after the last provider request, so its size is not measured yet. */
  unmeasured: boolean;
}

const REJECTED_NOTE =
  "Media from this call was not sent: the provider rejected a request that carried it. " +
  "Call the tool again if you still need it.";
const EVICTED_NOTE =
  "Media from this call is no longer attached: newer media filled the request size limit.";

export function providerCallId(toolCallId: string): string {
  return toolCallId.split("|")[0] ?? toolCallId;
}

/** Payload bytes of a block around its data URL. */
const BLOCK_BYTES = 160;

function mediaBytes(media: ClipMedia | null): number {
  if (media === null) return 0;
  const frames = media.frames.reduce((sum, frame) => sum + frame.dataUrl.length + BLOCK_BYTES, 0);
  return frames + (media.audio === null ? 0 : media.audio.dataUrl.length + BLOCK_BYTES);
}

export class MediaStore {
  #clips: Clip[] = [];
  readonly #maxBytes: number;

  constructor(maxBytes: number) {
    this.#maxBytes = maxBytes;
  }

  add(clip: NewClip): void {
    this.#clips.push({
      ...clip,
      droppedNote: null,
      confirmed: false,
      inRequest: false,
      unmeasured: true,
    });
    let total = this.#clips.reduce((sum, item) => sum + mediaBytes(item.media), 0);
    for (const item of this.#clips) {
      if (total <= this.#maxBytes) break;
      total -= mediaBytes(item.media);
      drop(item, EVICTED_NOTE);
    }
  }

  clipsFor(callId: string): readonly Clip[] {
    return this.#clips.filter((clip) => clip.callId === callId);
  }

  /** Bytes added since the last request; they are not part of its measured size. */
  unmeasuredBytes(): number {
    return this.#clips.reduce(
      (sum, clip) => sum + (clip.unmeasured ? mediaBytes(clip.media) : 0),
      0,
    );
  }

  framesFor(callId: string): number {
    return this.clipsFor(callId).reduce((sum, clip) => sum + (clip.media?.frames.length ?? 0), 0);
  }

  /** Record which clips the outgoing request carries. */
  requested(clips: ReadonlySet<Clip>): void {
    for (const clip of this.#clips) {
      clip.inRequest = clips.has(clip);
      clip.unmeasured = false;
    }
  }

  /** The provider accepted the last request, or the user stopped its response. */
  accepted(): void {
    for (const clip of this.#clips) if (clip.inRequest) clip.confirmed = true;
  }

  /** The provider refused the last request for a reason a retry cannot fix. */
  rejected(): void {
    for (const clip of this.#clips) if (clip.inRequest) drop(clip, REJECTED_NOTE);
  }

  /** Retries are over: media that no successful request has carried is not offered again. */
  dropUnconfirmed(): void {
    for (const clip of this.#clips)
      if (clip.inRequest && !clip.confirmed) drop(clip, REJECTED_NOTE);
  }

  clear(): void {
    this.#clips = [];
  }
}

function drop(clip: Clip, note: string): void {
  if (clip.media === null) return;
  clip.media = null;
  clip.droppedNote = note;
}
