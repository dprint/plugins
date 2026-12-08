import { afterEach, expect, it, vi } from "vitest";
import { fetchWithRetries, getRetryAfterMs } from "./fetchWithRetries.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("should retry a 429 after the Retry-After delay", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
  const fetchMock = stubFetch([
    new Response("slow down", { status: 429, headers: { "retry-after": "3" } }),
    new Response("ok"),
  ]);

  const promise = fetchWithRetries("https://example.com", undefined, 1);
  await vi.advanceTimersByTimeAsync(2_999);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  const response = await promise;
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(await response.text()).toEqual("ok");
});

it("should back off when a 429 has no Retry-After", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
  const fetchMock = stubFetch([new Response("", { status: 429 }), new Response("ok")]);

  const promise = fetchWithRetries("https://example.com", undefined, 1);
  await vi.advanceTimersByTimeAsync(1_000);
  expect((await promise).status).toEqual(200);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("should return the response when Retry-After asks for too long a wait", async () => {
  const fetchMock = stubFetch([
    new Response("", { status: 429, headers: { "retry-after": "3600" } }),
    new Response("ok"),
  ]);

  const response = await fetchWithRetries("https://example.com", undefined, 1);
  expect(response.status).toEqual(429);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("should not retry other client errors", async () => {
  const fetchMock = stubFetch([new Response("", { status: 404 }), new Response("ok")]);

  const response = await fetchWithRetries("https://example.com", undefined, 1);
  expect(response.status).toEqual(404);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("should stop waiting when the request is aborted", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const controller = new AbortController();
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.signal?.aborted) {
      throw new DOMException("aborted", "AbortError");
    }
    return new Response("", { status: 429, headers: { "retry-after": "5" } });
  });
  vi.stubGlobal("fetch", fetchMock);

  const promise = fetchWithRetries("https://example.com", { signal: controller.signal }, 1);
  controller.abort();
  await expect(promise).rejects.toThrow("aborted");
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("should parse Retry-After as seconds or an HTTP date", () => {
  const now = Date.parse("Tue, 08 Dec 2026 21:00:00 GMT");
  expect(getRetryAfterMs(null, now)).toBeUndefined();
  expect(getRetryAfterMs("0", now)).toEqual(0);
  expect(getRetryAfterMs(" 2 ", now)).toEqual(2_000);
  expect(getRetryAfterMs("Tue, 08 Dec 2026 21:00:05 GMT", now)).toEqual(5_000);
  // a date in the past means retry right away
  expect(getRetryAfterMs("Tue, 08 Dec 2026 20:59:00 GMT", now)).toEqual(0);
  expect(getRetryAfterMs("soon", now)).toBeUndefined();
});

function stubFetch(responses: Response[]) {
  const fetchMock = vi.fn(async () => {
    const response = responses.shift();
    if (response == null) {
      throw new Error("Unexpected fetch.");
    }
    return response;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
