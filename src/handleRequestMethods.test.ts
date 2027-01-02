import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { createRequestHandler } from "./handleRequest.js";
import { resetGitHubStateForTesting } from "./utils/github.js";

const VALID_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetGitHubStateForTesting();
});

it("returns 405 Method Not Allowed for unsupported HTTP methods without calling upstreams", async () => {
  const fetchMock = vi.fn(() => {
    throw new Error("unexpected upstream fetch");
  });
  vi.stubGlobal("fetch", fetchMock);
  const r2GetSpy = vi.spyOn(env.PLUGIN_CACHE, "get");
  const r2HeadSpy = vi.spyOn(env.PLUGIN_CACHE, "head");
  const analyticsSpy = vi.spyOn(env.DPRINT_PLUGIN_DOWNLOAD_ANALYTICS, "writeDataPoint");

  const { handleRequest } = createRequestHandler();

  for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
    const res = await handleRequest(new Request("https://plugins.dprint.dev/typescript-1.0.0.wasm", { method }));
    expect(res.status).toEqual(405);
    expect(res.headers.get("allow")).toEqual("GET, HEAD, OPTIONS");
    expect(res.headers.get("cache-control")).toEqual("no-store");
    expect(await res.text()).toEqual("Method Not Allowed");
  }

  expect(fetchMock).not.toHaveBeenCalled();
  expect(r2GetSpy).not.toHaveBeenCalled();
  expect(r2HeadSpy).not.toHaveBeenCalled();
  expect(analyticsSpy).not.toHaveBeenCalled();
});

it("answers OPTIONS preflight with 204 and CORS headers without touching backends", async () => {
  const fetchMock = vi.fn(() => {
    throw new Error("unexpected upstream fetch");
  });
  vi.stubGlobal("fetch", fetchMock);
  const r2HeadSpy = vi.spyOn(env.PLUGIN_CACHE, "head");

  const { handleRequest } = createRequestHandler();

  const prodRes = await handleRequest(
    new Request("https://plugins.dprint.dev/info.json", {
      method: "OPTIONS",
      headers: { origin: "https://dprint.dev" },
    }),
  );
  expect(prodRes.status).toEqual(204);
  expect(prodRes.body).toEqual(null);
  expect(prodRes.headers.get("allow")).toEqual("GET, HEAD, OPTIONS");
  expect(prodRes.headers.get("access-control-allow-origin")).toEqual("https://dprint.dev");
  expect(prodRes.headers.get("access-control-allow-methods")).toEqual("GET, HEAD, OPTIONS");
  expect(prodRes.headers.get("vary")).toEqual("Origin");
  expect(prodRes.headers.get("cache-control")).toEqual("public, max-age=86400");

  const localRes = await handleRequest(
    new Request("https://plugins.dprint.dev/info.json", {
      method: "OPTIONS",
      headers: { origin: "http://localhost:3000" },
    }),
  );
  expect(localRes.status).toEqual(204);
  expect(localRes.headers.get("access-control-allow-origin")).toEqual("http://localhost:3000");
  expect(localRes.headers.get("cache-control")).toEqual("private, no-store");

  const foreignRes = await handleRequest(
    new Request("https://plugins.dprint.dev/info.json", {
      method: "OPTIONS",
      headers: { origin: "https://evil.example" },
    }),
  );
  expect(foreignRes.status).toEqual(204);
  expect(foreignRes.headers.get("access-control-allow-origin")).toEqual("https://dprint.dev");

  expect(fetchMock).not.toHaveBeenCalled();
  expect(r2HeadSpy).not.toHaveBeenCalled();
});

it("handles HEAD for plugins using r2Head or upstream HEAD without downloading bodies or writing analytics", async () => {
  const seenRequests: Array<{ url: string; method: string }> = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    seenRequests.push({ url, method });
    if (url.includes("/99.0.1/")) {
      return new Response(null, {
        status: 200,
        headers: {
          "content-type": "application/wasm",
          "content-length": String(20 * 1024 * 1024),
        },
      });
    }
    if (url.includes("/99.0.404/")) {
      return new Response(null, { status: 404 });
    }
    return new Response(method === "HEAD" ? null : VALID_WASM, {
      status: 200,
      headers: {
        "content-type": "application/wasm",
        "content-length": String(VALID_WASM.byteLength),
      },
    });
  });
  vi.stubGlobal("fetch", fetchMock);

  const r2GetSpy = vi.spyOn(env.PLUGIN_CACHE, "get");
  const r2HeadSpy = vi.spyOn(env.PLUGIN_CACHE, "head");
  const r2PutSpy = vi.spyOn(env.PLUGIN_CACHE, "put");
  const analyticsSpy = vi.spyOn(env.DPRINT_PLUGIN_DOWNLOAD_ANALYTICS, "writeDataPoint");

  const { handleRequest } = createRequestHandler();

  // cold HEAD hits r2Head then upstream HEAD without calling r2Get or r2Put
  const coldHead = await handleRequest(
    new Request("https://plugins.dprint.dev/typescript-99.0.0.wasm", { method: "HEAD" }),
  );
  expect(coldHead.status).toEqual(200);
  expect(coldHead.body).toEqual(null);
  expect(coldHead.headers.get("content-type")).toEqual("application/wasm");
  expect(coldHead.headers.get("content-length")).toEqual(String(VALID_WASM.byteLength));
  expect(r2HeadSpy).toHaveBeenCalledTimes(1);
  expect(r2GetSpy).not.toHaveBeenCalled();
  expect(r2PutSpy).not.toHaveBeenCalled();
  expect(seenRequests).toEqual([
    { url: "https://github.com/dprint/dprint-plugin-typescript/releases/download/99.0.0/plugin.wasm", method: "HEAD" },
  ]);

  // untrusted HEAD exceeding 15MB returns 413 without downloading body
  seenRequests.length = 0;
  const tooLargeHead = await handleRequest(
    new Request("https://plugins.dprint.dev/someone/dprint-plugin-big-99.0.1.wasm", { method: "HEAD" }),
  );
  expect(tooLargeHead.status).toEqual(413);
  expect(tooLargeHead.body).toEqual(null);
  expect(tooLargeHead.headers.get("cache-control")).toEqual("no-store");
  expect(seenRequests).toEqual([
    { url: "https://github.com/someone/dprint-plugin-big/releases/download/99.0.1/plugin.wasm", method: "HEAD" },
  ]);

  // HEAD on missing upstream asset returns 404 with null body
  const notFoundHead = await handleRequest(
    new Request("https://plugins.dprint.dev/typescript-99.0.404.wasm", { method: "HEAD" }),
  );
  expect(notFoundHead.status).toEqual(404);
  expect(notFoundHead.body).toEqual(null);

  // R2-backed HEAD uses r2Head and skips r2Get and GitHub fetch
  await env.PLUGIN_CACHE.put(
    "dprint/dprint-plugin-typescript/releases/download/99.0.2/plugin.wasm",
    VALID_WASM.buffer.slice(0),
    { httpMetadata: { contentType: "application/wasm" } },
  );
  seenRequests.length = 0;
  r2GetSpy.mockClear();
  r2HeadSpy.mockClear();
  const r2HeadRes = await handleRequest(
    new Request("https://plugins.dprint.dev/typescript-99.0.2.wasm", { method: "HEAD" }),
  );
  expect(r2HeadRes.status).toEqual(200);
  expect(r2HeadRes.body).toEqual(null);
  expect(r2HeadRes.headers.get("content-length")).toEqual(String(VALID_WASM.byteLength));
  expect(r2HeadSpy).toHaveBeenCalledTimes(1);
  expect(r2GetSpy).not.toHaveBeenCalled();
  expect(seenRequests).toEqual([]);

  // static routes return null body for HEAD
  const robotsHead = await handleRequest(new Request("https://plugins.dprint.dev/robots.txt", { method: "HEAD" }));
  expect(robotsHead.status).toEqual(200);
  expect(robotsHead.body).toEqual(null);
  expect(robotsHead.headers.get("content-type")).toEqual("text/plain; charset=utf-8");

  expect(analyticsSpy).not.toHaveBeenCalled();
});

it("handles HEAD edge cases: memoryCache localhost CORS, gzip content-length, 405->502, unexpected bodies, dynamic routes, and 500/429 errors", async () => {
  let cancelledUnexpectedBody = false;
  let cliFetches = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (url.includes("/99.1.405/")) {
      return new Response(null, { status: 405 });
    }
    if (url.includes("/99.1.500/")) {
      throw new Error("network failure");
    }
    if (url.includes("/99.1.gzip/")) {
      const unexpectedBody = new ReadableStream({
        cancel() {
          cancelledUnexpectedBody = true;
        },
      });
      return new Response(unexpectedBody, {
        status: 200,
        headers: {
          "content-type": "application/wasm",
          "content-encoding": "gzip",
          "content-length": "1234",
        },
      });
    }
    if (url === "https://api.github.com/repos/dprint/dprint-plugin-toml/releases") {
      cliFetches++;
      return new Response(
        JSON.stringify([{
          tag_name: "0.7.0",
          draft: false,
          prerelease: false,
          assets: [{ name: "plugin.wasm", digest: null }],
        }]),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-ratelimit-limit": "5000",
            "x-ratelimit-remaining": "10",
            "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 60),
          },
        },
      );
    }
    return new Response(method === "HEAD" ? null : VALID_WASM, {
      status: 200,
      headers: {
        "content-type": "application/wasm",
        "content-length": String(VALID_WASM.byteLength),
      },
    });
  });
  vi.stubGlobal("fetch", fetchMock);

  const handler = createRequestHandler();

  // warm memoryCache via GET, then verify HEAD hits memoryCache with localhost CORS
  const warmGet = await handler.handleRequest(new Request("https://plugins.dprint.dev/typescript-99.1.0.wasm"));
  expect(warmGet.status).toEqual(200);
  await warmGet.arrayBuffer();
  fetchMock.mockClear();

  const memHead = await handler.handleRequest(
    new Request("https://plugins.dprint.dev/typescript-99.1.0.wasm", {
      method: "HEAD",
      headers: { origin: "http://localhost:8080" },
    }),
  );
  expect(memHead.status).toEqual(200);
  expect(memHead.body).toEqual(null);
  expect(memHead.headers.get("content-length")).toEqual(String(VALID_WASM.byteLength));
  expect(memHead.headers.get("access-control-allow-origin")).toEqual("http://localhost:8080");
  expect(memHead.headers.get("cache-control")).toEqual("private, no-store");
  expect(fetchMock).not.toHaveBeenCalled();

  // upstream 405 on HEAD maps to 502 with null body
  const mapped502 = await handler.handleRequest(
    new Request("https://plugins.dprint.dev/typescript-99.1.405.wasm", { method: "HEAD" }),
  );
  expect(mapped502.status).toEqual(502);
  expect(mapped502.body).toEqual(null);

  // unexpected upstream body is cancelled and content-length omitted when content-encoding is set
  const gzipHead = await handler.handleRequest(
    new Request("https://plugins.dprint.dev/typescript-99.1.gzip.wasm", { method: "HEAD" }),
  );
  expect(gzipHead.status).toEqual(200);
  expect(gzipHead.body).toEqual(null);
  expect(gzipHead.headers.get("content-length")).toEqual(null);
  expect(cancelledUnexpectedBody).toBe(true);

  // unhandled error on HEAD strips body on the 500 error boundary
  const errHead = await handler.handleRequest(
    new Request("https://plugins.dprint.dev/typescript-99.1.500.wasm", { method: "HEAD" }),
  );
  expect(errHead.status).toEqual(500);
  expect(errHead.body).toEqual(null);

  // HEAD on dynamic JSON route returns null body and does not populate edge cache
  const latestHead = await handler.handleRequest(
    new Request("https://plugins.dprint.dev/dprint/toml/latest.json", { method: "HEAD" }),
  );
  expect(latestHead.status).toEqual(200);
  expect(latestHead.body).toEqual(null);
  expect(latestHead.headers.get("content-type")).toEqual("application/json; charset=utf-8");

  const defaultCache = (caches as unknown as { default?: Cache }).default;
  const cachedLatest = await defaultCache?.match(
    new Request("https://plugins.dprint.dev/dprint/toml/latest.json?__v=compact"),
  );
  expect(cachedLatest).toBeUndefined();
  expect(cliFetches).toEqual(1);

  // GitHubRateLimitError thrown during HEAD strips body on the catch-path 429 response
  const ghRateLimitedHead = await handler.handleRequest(
    new Request("https://plugins.dprint.dev/someone/ratelimited/latest.json", { method: "HEAD" }),
  );
  expect(ghRateLimitedHead.status).toEqual(429);
  expect(ghRateLimitedHead.body).toEqual(null);
  expect(ghRateLimitedHead.headers.get("retry-after")).not.toEqual(null);

  // IP rate-limited HEAD also strips body on the 429 response
  if (env.GENERAL_RATE_LIMITER != null) {
    const rateLimitSpy = vi.spyOn(env.GENERAL_RATE_LIMITER, "limit").mockResolvedValueOnce({ success: false });
    const rateLimitedHead = await handler.handleRequest(
      new Request("https://plugins.dprint.dev/robots.txt", {
        method: "HEAD",
        headers: { "cf-connecting-ip": "198.51.100.10" },
      }),
    );
    expect(rateLimitedHead.status).toEqual(429);
    expect(rateLimitedHead.body).toEqual(null);
    rateLimitSpy.mockRestore();
  }
});
