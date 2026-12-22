# Media extraction contract

`extractMedia(request, options?)` turns an interval of one local media file or one direct
HTTP(S) media URL into timestamped JPEG frames and one MP3 clip of the same interval. It
returns a provider-independent `MediaExtraction`; delivery, capability checks and request
budgets belong to the caller.

## Request and result

- `request`: `{ source, startSeconds, durationSeconds, fps? }`. Without `fps` the result has
  audio only. `startSeconds` and `durationSeconds` are on the original file timeline, not
  relative to a seek keyframe.
- `frames`: each frame has `sampleTimeSeconds` (the sampling grid time on the original file),
  `ptsSeconds` (the real decoded PTS on the original file, normalized so the container's
  `format.start_time` is 0) and `ptsOffsetSeconds = ptsSeconds - sampleTimeSeconds`. Frames
  are upright (rotation is applied), scaled to fit 512x512 with even dimensions, and carry no
  container metadata.
- `audio`: MP3 (`audio/mpeg`, 44.1 kHz stereo 128 kbps) aligned to the requested start of the
  file timeline: missing audio before the first track sample is leading silence. The clip ends
  at the earlier of the requested end, the audio track end and the file end. `audibleStartSeconds`
  and `audibleEndSeconds` report where real samples lie on the file timeline. `audio` is null
  when the file has no audio track, nothing in the interval is audible, or the clipped audio
  encodes to less than 400 bytes of MP3.
- `coverage`: `requested` repeats the request; `decoded` reports the decoded span, frame count,
  expected frame count and audio seconds; `gaps` lists `{ media, reason }` for every missing or
  shortened part. Reasons are `no audio track`, `no video track`, `end of file`, `budget`,
  `stream starts later` and `too short` (an overlapping audio interval decoded to less than 400
  bytes of MP3). Track absence is recorded even when frames were not requested.

## Limits and failure

- Defaults: 128 MiB download, 300 s duration (longer requests are truncated and marked `budget`
  on the present media), 45 s decode time, 20 MiB output bytes. Limits are options.
- Exceeding download bytes, decode time or output bytes throws a typed error
  (`MediaDownloadLimitError`, `MediaDecodeTimeoutError`, `MediaOutputLimitError`). A missing
  `ffmpeg` or `ffprobe` throws `MediaToolMissingError` with the program name and install hint.
- Caller cancellation aborts the download and kills decoder processes; temporary files are
  removed before the rejected promise settles.

## Security

- URLs are acquired only through `pi-agent-web`'s shared HTTP acquisition (`acquireWebBytes`),
  with its redirect following, headers and timeout. There is no browser fallback.
- `ffmpeg` and `ffprobe` are taken from `PATH`; both must be FFmpeg 5.1 or newer, because frame
  extraction uses `-fps_mode` (added in 5.1). They receive only the downloaded/local file, and
  run with `-protocol_whitelist file` and a media demuxer format whitelist so a playlist or
  container cannot make the decoder open another file or a network URL.
- No base64 or media bytes are logged by this module.
