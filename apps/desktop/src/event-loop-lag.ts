export interface LagClock {
  now(): number;
  every(callback: () => void, intervalMs: number): {unref?(): unknown};
  cancel(handle: unknown): void;
}
const systemClock: LagClock = {now: () => performance.now(), every: (callback, intervalMs) => setInterval(callback, intervalMs),
  cancel: handle => clearInterval(handle as ReturnType<typeof setInterval>)};

/**
 * Reports when a periodic timer fires more than `thresholdMs` late: the event loop (in Electron main, also
 * Chromium's browser UI thread) ran nothing for that long. A report can only be written after the stall
 * ends; `gapMs` then gives its length, so the stall began `gapMs` before the report time. At most `maxPerMinute` stalls
 * are reported in a minute; the next report counts the ones left out as `skipped`.
 */
export function monitorEventLoopLag(report: (facts: {gapMs: number; lateMs: number; skipped?: number}) => void,
  {intervalMs = 250, thresholdMs = 1000, maxPerMinute = Infinity, clock = systemClock}: {intervalMs?: number; thresholdMs?: number; maxPerMinute?: number; clock?: LagClock} = {}): () => void {
  let last = clock.now(), minute = last, reported = 0, skipped = 0;
  const handle = clock.every(() => {
    const now = clock.now(), gap = now - last; last = now;
    if (gap - intervalMs <= thresholdMs) return;
    if (now - minute >= 60_000) { minute = now; reported = 0; }
    if (reported >= maxPerMinute) { skipped++; return; }
    report({gapMs: Math.round(gap), lateMs: Math.round(gap - intervalMs), ...(skipped > 0 ? {skipped} : {})});
    reported++; skipped = 0;
  }, intervalMs);
  // Diagnostics never keep the application alive.
  handle.unref?.();
  return () => clock.cancel(handle);
}
