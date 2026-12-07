const minReadIntervalMs = 33;

export function createX11InputReader<Action>(
  take: () => Promise<Action[]>,
  receive: (actions: Action[]) => void,
  onError: (error: unknown) => void,
) {
  let pending = false;
  let reading = false;
  let generation = 0;
  let timer: number | undefined;
  let nextReadAt = 0;
  let retryAt = 0;
  let retryDelay = 100;

  function schedule(): void {
    if (!pending || reading || timer !== undefined || document.hidden) return;
    // Yield to the event loop and keep IPC independent of scene paint.
    const delay = Math.max(0, Math.ceil(Math.max(retryAt, nextReadAt) - performance.now()));
    timer = window.setTimeout(read, delay);
  }

  async function read(): Promise<void> {
    timer = undefined;
    if (document.hidden) return;
    reading = true;
    pending = false;
    const currentGeneration = generation;
    nextReadAt = performance.now() + minReadIntervalMs;
    try {
      let actions: Action[];
      try {
        actions = await take();
      } catch (error) {
        if (currentGeneration === generation) {
          if (retryDelay === 100) onError(error);
          // A failed invoke can leave the producer's ready notification armed.
          pending = true;
          retryAt = performance.now() + retryDelay;
          retryDelay = Math.min(1_000, retryDelay * 2);
        }
        return;
      }
      if (currentGeneration === generation) {
        retryAt = 0;
        retryDelay = 100;
        try {
          receive(actions);
        } catch (error) {
          onError(error);
        }
      }
    } finally {
      reading = false;
      schedule();
    }
  }

  return {
    notify(): void {
      pending = true;
      schedule();
    },
    invalidate(): void {
      generation++;
      window.clearTimeout(timer);
      timer = undefined;
      retryAt = 0;
      retryDelay = 100;
    },
  };
}
