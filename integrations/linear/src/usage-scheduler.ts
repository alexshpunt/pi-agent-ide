const INITIAL_DELAY_MS = 30_000;
const CHECK_INTERVAL_MS = 5 * 60_000;

/** Run quota measurements independently of user operations and stop with the session. */
export function createLinearUsageScheduler(probe: (signal: AbortSignal) => Promise<void>) {
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function stop(): void {
    controller?.abort();
    controller = undefined;
    if (timer) clearTimeout(timer);
    timer = undefined;
  }
  function start(): void {
    stop();
    const active = new AbortController();
    controller = active;
    const schedule = (delay: number) => {
      timer = setTimeout(() => {
        timer = undefined;
        void Promise.resolve()
          .then(() => {
            active.signal.throwIfAborted();
            return probe(active.signal);
          })
          // Quota observations are best effort and must not affect the session.
          .catch(() => {})
          .then(() => {
            if (!active.signal.aborted) schedule(CHECK_INTERVAL_MS);
          });
      }, delay);
      timer.unref();
    };
    schedule(INITIAL_DELAY_MS);
  }
  return { start, stop };
}
