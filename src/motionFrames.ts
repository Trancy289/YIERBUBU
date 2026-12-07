const frameLeadMs = 8;

export function createMotionFrames(tick: (time: number) => boolean, intervalAt: (time: number) => number) {
  let frame: number | null = null;
  let timer: number | undefined;
  let timerAt = Infinity;
  let lastFrame = -Infinity;
  let updating = false;
  let requestedDuringTick = false;

  function request(): void {
    if (updating) {
      requestedDuringTick = true;
      return;
    }
    if (frame !== null) return;
    const now = performance.now();
    const readyAt = lastFrame + intervalAt(now) - frameLeadMs;
    if (timer !== undefined && timerAt <= readyAt) return;
    if (timer !== undefined) window.clearTimeout(timer);
    timer = undefined;
    if (readyAt <= now) {
      frame = requestAnimationFrame(advance);
    } else {
      timerAt = readyAt;
      timer = window.setTimeout(() => {
        timer = undefined;
        frame = requestAnimationFrame(advance);
      }, Math.ceil(readyAt - now));
    }
  }

  function advance(time: number): void {
    frame = null;
    if (time + 1 < lastFrame + intervalAt(time)) {
      request();
      return;
    }
    lastFrame = time;
    updating = true;
    requestedDuringTick = false;
    let more: boolean;
    try {
      more = tick(time);
    } finally {
      updating = false;
    }
    if (more || requestedDuringTick) request();
  }

  return {
    request,
    cancel(): void {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      window.clearTimeout(timer);
      timer = undefined;
      lastFrame = -Infinity;
      requestedDuringTick = false;
    },
  };
}

export function createTypingPace() {
  let edgeCredit = 0;
  let lastInputAt = 0;
  let burstUntil = 0;
  let slowUntil = 0;

  return {
    recordEdges(edges: number, now: number): void {
      // Decay at 100 edges per second. Cap the credit so a delayed, very
      // large batch only affects the next few paints.
      edgeCredit = Math.min(12, Math.max(0, edgeCredit - (now - lastInputAt) / 10) + edges);
      lastInputAt = now;
      if (edgeCredit >= 8) burstUntil = now + 180;
    },
    recordPaint(now: number, elapsed: number): void {
      if (elapsed > 16) slowUntil = now + 250;
    },
    burst(now: number): boolean {
      return now < burstUntil;
    },
    interval(now: number): number {
      return now < slowUntil ? 1000 / 15 : now < burstUntil ? 1000 / 18 : 1000 / 30;
    },
    reset(): void {
      edgeCredit = 0;
      burstUntil = 0;
      slowUntil = 0;
    },
  };
}
