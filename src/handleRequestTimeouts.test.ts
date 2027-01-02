import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { createRequestHandler } from "./handleRequest.js";
import { getDownloadCounts, resetDownloadCountsForTesting } from "./utils/analytics.js";
import { resetGitHubStateForTesting } from "./utils/github.js";
import { getNpmLatestVersions } from "./utils/npm.js";

const VALID_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetGitHubStateForTesting();
  resetDownloadCountsForTesting();
});

it("returns 504 Gateway Timeout when an upstream plugin GET stalls on headers or body read", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});

  // stall on headers (respects AbortSignal)
  vi.stubGlobal(
    "fetch",
    vi.fn((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      })
    ),
  );

  const { handleRequest } = createRequestHandler();
  const headerStallPromise = handleRequest(new Request("https://plugins.dprint.dev/typescript-88.0.1.wasm"));
  await vi.advanceTimersByTimeAsync(20_500);
  const headerStallRes = await headerStallPromise;
  expect(headerStallRes.status).toEqual(504);
  expect(headerStallRes.headers.get("cache-control")).toEqual("no-store");
  expect(headerStallRes.headers.get("x-content-type-options")).toEqual("nosniff");
  expect(await headerStallRes.text()).toEqual("Gateway Timeout");

  // stall mid-body after 200 headers
  let streamCancelled = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      const stalledStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([0x00, 0x61, 0x73, 0x6d]));
        },
        cancel() {
          streamCancelled = true;
        },
      });
      return new Response(stalledStream, {
        status: 200,
        headers: { "content-type": "application/wasm" },
      });
    }),
  );

  const bodyStallPromise = handleRequest(new Request("https://plugins.dprint.dev/typescript-88.0.2.wasm"));
  await vi.advanceTimersByTimeAsync(20_500);
  const bodyStallRes = await bodyStallPromise;
  expect(bodyStallRes.status).toEqual(504);
  expect(bodyStallRes.headers.get("cache-control")).toEqual("no-store");
  expect(await bodyStallRes.text()).toEqual("Gateway Timeout");
  expect(streamCancelled).toBe(true);
  expect(await env.PLUGIN_CACHE.head("dprint/dprint-plugin-typescript/releases/download/88.0.2/plugin.wasm"))
    .toBeNull();

  // subsequent request for the same URL succeeds (504 did not poison caches or inFlightFetches)
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(VALID_WASM, { status: 200, headers: { "content-type": "application/wasm" } })),
  );
  const recoveryRes = await handleRequest(new Request("https://plugins.dprint.dev/typescript-88.0.2.wasm"));
  expect(recoveryRes.status).toEqual(200);
  expect(new Uint8Array(await recoveryRes.arrayBuffer())).toEqual(VALID_WASM);
});

it("does not abort >16MB trusted streams after headers arrive and preserves 500 for non-timeout errors", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});

  const totalSize = 17 * 1024 * 1024;
  let capturedSignal: AbortSignal | undefined;
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
        },
      });
      return new Response(body, {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(totalSize),
        },
      });
    }),
  );

  const { handleRequest } = createRequestHandler();
  const streamRes = await handleRequest(
    new Request("https://plugins.dprint.dev/dprint/dprint-plugin-prettier/88.0.9/asset/large.zip"),
  );
  expect(streamRes.status).toEqual(200);

  // advancing past 20s after headers returned must not abort the active stream
  await vi.advanceTimersByTimeAsync(25_000);
  expect(capturedSignal?.aborted).toBe(false);
  streamController!.enqueue(new Uint8Array([1, 2, 3, 4]));
  streamController!.close();
  expect(new Uint8Array(await streamRes.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));

  // non-timeout upstream rejections remain 500 (not misclassified as 504)
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("connection reset");
    }),
  );
  const getErr = await handleRequest(new Request("https://plugins.dprint.dev/typescript-88.0.10.wasm"));
  expect(getErr.status).toEqual(500);
  expect(await getErr.text()).toEqual("Internal Server Error");

  const headErr = await handleRequest(
    new Request("https://plugins.dprint.dev/typescript-88.0.10.wasm", { method: "HEAD" }),
  );
  expect(headErr.status).toEqual(500);
  expect(headErr.body).toEqual(null);
});

it("times out stalled npm response body reads cleanly", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});

  let npmStreamCancelled = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      const stalledStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`{"version":"1.`));
        },
        cancel() {
          npmStreamCancelled = true;
        },
      });
      return new Response(stalledStream, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );

  const pkg = `@dprint/timeout-test-${Date.now()}`;
  const versionsPromise = getNpmLatestVersions([pkg]);
  await vi.advanceTimersByTimeAsync(10_500);
  const versions = await versionsPromise;
  expect(versions.has(pkg)).toBe(false);
  expect(npmStreamCancelled).toBe(true);
});

it("returns 504 with null body when an upstream plugin HEAD times out", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      })
    ),
  );

  const { handleRequest } = createRequestHandler();
  const headPromise = handleRequest(
    new Request("https://plugins.dprint.dev/typescript-88.0.3.wasm", { method: "HEAD" }),
  );
  await vi.advanceTimersByTimeAsync(10_500);
  const headRes = await headPromise;
  expect(headRes.status).toEqual(504);
  expect(headRes.body).toEqual(null);
  expect(headRes.headers.get("cache-control")).toEqual("no-store");
});

it("times out stalled Analytics Engine SQL queries and returns undefined cleanly", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const originalAccountId = env.CLOUDFLARE_ACCOUNT_ID;
  const originalToken = env.DPRINT_PLUGINS_ANALYTICS_TOKEN;
  env.CLOUDFLARE_ACCOUNT_ID = "test-account";
  env.DPRINT_PLUGINS_ANALYTICS_TOKEN = "test-token";

  let analyticsStreamCancelled = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      const stalledStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`{"data":[`));
        },
        cancel() {
          analyticsStreamCancelled = true;
        },
      });
      return new Response(stalledStream, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );

  try {
    const countsPromise = getDownloadCounts();
    await vi.advanceTimersByTimeAsync(10_500);
    expect(await countsPromise).toBeUndefined();
    expect(analyticsStreamCancelled).toBe(true);
  } finally {
    env.CLOUDFLARE_ACCOUNT_ID = originalAccountId;
    env.DPRINT_PLUGINS_ANALYTICS_TOKEN = originalToken;
  }
});
