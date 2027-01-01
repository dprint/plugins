import { withTimeout } from "./withTimeout.js";

/** Error thrown when an actioner's pending queue has reached its capacity. */
export class QueueFullError extends Error {
  constructor() {
    super("Too many queued requests.");
    this.name = "QueueFullError";
  }
}

export interface SynchronizedActionerOptions {
  /** Maximum number of active and queued actions allowed at once. */
  maxQueueSize?: number;
}

/** Creates an object that only lets one action execute at a time. */
export function createSynchronizedActioner(options?: SynchronizedActionerOptions) {
  const maxQueueSize = options?.maxQueueSize ?? Infinity;
  let previousPromise: Promise<unknown> = Promise.resolve();
  let pendingCount = 0;

  function doAction<T>(action: () => Promise<T>): Promise<T> {
    if (pendingCount >= maxQueueSize) {
      return Promise.reject(new QueueFullError());
    }
    pendingCount++;
    const newPromise = inner(previousPromise);
    previousPromise = newPromise;
    return newPromise;

    async function inner(pastPromise: Promise<unknown>) {
      try {
        try {
          await pastPromise;
        } catch {
          // ignore
        }

        return await action();
      } finally {
        pendingCount--;
      }
    }
  }

  function doActionWithTimeout<T>(action: (signal: AbortSignal) => Promise<T>, timeoutMs: number) {
    return doAction(() => withTimeout(action, timeoutMs));
  }

  return { doAction, doActionWithTimeout };
}
