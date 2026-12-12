// a longer wait than this is returned as the response instead, since the
// callers give up on a request after about this long anyway
const MAX_RETRY_AFTER_MS = 10_000;

/**
 * Fetches the url, retrying server errors and rate limiting (429).
 *
 * Waits as long as the response's `Retry-After` header asks, or backs off
 * exponentially when it has none.
 */
export async function fetchWithRetries(
  url: string,
  init?: RequestInit,
  retries = 3,
): Promise<Response> {
  for (let i = 0; i <= retries; i++) {
    const response = await fetch(url, init);
    if (!shouldRetry(response.status) || i === retries) {
      return response;
    }
    const delayMs = getRetryAfterMs(response.headers.get("retry-after")) ?? Math.min(1000 * 2 ** i, 2500);
    if (delayMs > MAX_RETRY_AFTER_MS) {
      return response;
    }
    // a warning, since the request is tried again
    console.warn(`Fetch attempt ${i + 1} failed: ${response.status} for ${url}`);
    // the body is never read, so release it before waiting
    await response.body?.cancel();
    await delay(delayMs, init?.signal);
  }
  throw new Error("unreachable");
}

/** Gets the wait from a `Retry-After` header, which is either seconds or an HTTP date. */
export function getRetryAfterMs(value: string | null, now = Date.now()): number | undefined {
  if (value == null) {
    return undefined;
  }
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

function shouldRetry(status: number) {
  return status === 429 || status >= 500;
}

// resolves early when the request is aborted, so the next fetch fails right
// away with the abort error instead of waiting out the delay
function delay(ms: number, signal: AbortSignal | null | undefined) {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timeout = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", done);
      resolve();
    }
  });
}
