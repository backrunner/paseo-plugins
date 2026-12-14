export function assertNotAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    const reason = (signal as AbortSignal & { reason?: unknown }).reason;
    if (reason instanceof Error) throw reason;
    const err = new Error('The operation was aborted.');
    err.name = 'AbortError';
    throw err;
  }
}

export function createDerivedSignal(
  signals: readonly AbortSignal[],
  timeoutMs?: number,
): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const listeners: { target: AbortSignal; handler: () => void }[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;

  const cleanup = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    for (const { target, handler } of listeners) {
      target.removeEventListener('abort', handler);
    }
    listeners.length = 0;
  };

  const abortWith = (reason?: unknown) => {
    (controller as unknown as { abort(reason?: unknown): void }).abort(reason);
  };

  for (const sig of signals) {
    if (sig.aborted) {
      abortWith((sig as AbortSignal & { reason?: unknown }).reason);
      return { signal: controller.signal, dispose: cleanup };
    }
    const handler = () => {
      cleanup();
      abortWith((sig as AbortSignal & { reason?: unknown }).reason);
    };
    sig.addEventListener('abort', handler, { once: true });
    listeners.push({ target: sig, handler });
  }

  if (typeof timeoutMs === 'number' && timeoutMs > 0) {
    timer = setTimeout(() => {
      cleanup();
      const timeoutErr = new Error(`Timed out after ${timeoutMs}ms`);
      timeoutErr.name = 'TimeoutError';
      abortWith(timeoutErr);
    }, timeoutMs);
  }

  return { signal: controller.signal, dispose: cleanup };
}
