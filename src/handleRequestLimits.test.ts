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

it("redirects unapproved latest non-wasm plugins and schemas to GitHub instead of proxying", async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://api.github.com/")) {
      return new Response(null, { status: 404 });
    }
    throw new Error(`Unexpected upstream download: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);

  const { handleRequest } = createRequestHandler();

  const jsonRes = await handleRequest(new Request("https://plugins.dprint.dev/someone/some-repo-latest.json"));
  expect(jsonRes.status).toEqual(302);
  expect(jsonRes.headers.get("location")).toEqual(
    "https://github.com/someone/some-repo/releases/latest/download/plugin.json",
  );

  const schemaRes = await handleRequest(
    new Request("https://plugins.dprint.dev/someone/some-repo/latest/schema.json"),
  );
  expect(schemaRes.status).toEqual(302);
  expect(schemaRes.headers.get("location")).toEqual(
    "https://github.com/someone/some-repo/releases/latest/download/schema.json",
  );
});

it("does not store untrusted third-party wasm plugins in R2 and validates wasm magic bytes", async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://api.github.com/")) {
      return new Response(null, { status: 404 });
    }
    if (url.includes("/invalid/")) {
      return new Response("not wasm bytes", {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }
    return new Response(VALID_WASM, {
      status: 200,
      headers: { "content-type": "application/wasm" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);

  const { handleRequest } = createRequestHandler();

  const validRes = await handleRequest(new Request("https://plugins.dprint.dev/thirdparty/valid-1.0.0.wasm"));
  expect(validRes.status).toEqual(200);
  expect(new Uint8Array(await validRes.arrayBuffer())).toEqual(VALID_WASM);
  // untrusted repo must not be persisted in R2
  const r2Obj = await env.PLUGIN_CACHE.get("thirdparty/valid/releases/download/1.0.0/plugin.wasm");
  expect(r2Obj).toEqual(null);

  const invalidRes = await handleRequest(new Request("https://plugins.dprint.dev/thirdparty/invalid-1.0.0.wasm"));
  expect(invalidRes.status).toEqual(502);
});

it("enforces smaller size limit for untrusted repos and higher limit for trusted repos", async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://api.github.com/")) {
      return new Response(null, { status: 404 });
    }
    if (url.includes("/thirdparty/big/")) {
      return new Response(new Uint8Array(16), {
        status: 200,
        headers: { "content-length": String(20 * 1024 * 1024) },
      });
    }
    if (url.includes("/dprint/dprint-plugin-prettier/releases/download/9.9.9/huge.zip")) {
      return new Response(new Uint8Array(16), {
        status: 200,
        headers: { "content-length": String(101 * 1024 * 1024) },
      });
    }
    if (url.includes("/dprint/dprint-plugin-prettier/releases/download/9.9.8/medium.zip")) {
      // 17MB (> 16MB buffer threshold, < 100MB trusted limit)
      const size = 17 * 1024 * 1024;
      let remaining = size;
      const chunk = new Uint8Array(1024 * 1024);
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (remaining <= 0) {
            controller.close();
            return;
          }
          const toSend = Math.min(remaining, chunk.byteLength);
          controller.enqueue(toSend === chunk.byteLength ? chunk : chunk.subarray(0, toSend));
          remaining -= toSend;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "application/zip",
          "content-length": String(size),
        },
      });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);

  const { handleRequest } = createRequestHandler();

  // untrusted repo over 15MB is rejected with 413
  const untrustedTooBig = await handleRequest(new Request("https://plugins.dprint.dev/thirdparty/big-1.0.0.wasm"));
  expect(untrustedTooBig.status).toEqual(413);

  // trusted repo over 100MB is rejected with 413
  const trustedTooBig = await handleRequest(
    new Request("https://plugins.dprint.dev/dprint/dprint-plugin-prettier/9.9.9/asset/huge.zip"),
  );
  expect(trustedTooBig.status).toEqual(413);

  // trusted repo at 17MB (> untrusted limit and > buffer threshold) streams cleanly and caches in R2
  const waitUntilPromises: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      waitUntilPromises.push(p);
    },
  } as unknown as ExecutionContext;
  const trustedStreamed = await handleRequest(
    new Request("https://plugins.dprint.dev/dprint/dprint-plugin-prettier/9.9.8/asset/medium.zip"),
    ctx,
  );
  expect(trustedStreamed.status).toEqual(200);
  const bytes = await trustedStreamed.arrayBuffer();
  expect(bytes.byteLength).toEqual(17 * 1024 * 1024);
  await Promise.all(waitUntilPromises);

  const cached = await env.PLUGIN_CACHE.get(
    "dprint/dprint-plugin-prettier/releases/download/9.9.8/medium.zip",
  );
  expect(cached?.size).toEqual(17 * 1024 * 1024);
  await cached?.body.cancel();
});

it("deduplicates concurrent cold fetches for the same plugin URL", async () => {
  let release!: () => void;
  let markFetchStarted!: () => void;
  const fetchStarted = new Promise<void>((resolve) => {
    markFetchStarted = resolve;
  });
  let fetchCount = 0;
  const fetchMock = vi.fn(() => {
    fetchCount++;
    markFetchStarted();
    return new Promise<Response>((resolve) => {
      release = () =>
        resolve(
          new Response(VALID_WASM, {
            status: 200,
            headers: { "content-type": "application/wasm" },
          }),
        );
    });
  });
  vi.stubGlobal("fetch", fetchMock);

  const { handleRequest } = createRequestHandler();
  const p1 = handleRequest(new Request("https://plugins.dprint.dev/typescript-99.99.99.wasm"));
  const p2 = handleRequest(new Request("https://plugins.dprint.dev/typescript-99.99.99.wasm"));
  await fetchStarted;
  release();

  const [r1, r2] = await Promise.all([p1, p2]);
  expect(r1.status).toEqual(200);
  expect(r2.status).toEqual(200);
  expect(new Uint8Array(await r1.arrayBuffer())).toEqual(VALID_WASM);
  expect(new Uint8Array(await r2.arrayBuffer())).toEqual(VALID_WASM);
  expect(fetchCount).toEqual(1);
});

it("rejects chunked untrusted responses exceeding the size limit without Content-Length", async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://api.github.com/")) {
      return new Response(null, { status: 404 });
    }
    let sent = 0;
    const chunk = new Uint8Array(1024 * 1024);
    chunk.set(VALID_WASM, 0);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 16 * 1024 * 1024) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
        sent += chunk.byteLength;
      },
    });
    return new Response(stream, { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);

  const { handleRequest } = createRequestHandler();
  const res = await handleRequest(new Request("https://plugins.dprint.dev/thirdparty/chunked-1.0.0.wasm"));
  expect(res.status).toEqual(413);
});

it("rejects untrusted wasm spoofing a small Content-Length while streaming over 15MB", async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://api.github.com/")) {
      return new Response(null, { status: 404 });
    }
    let sent = 0;
    const chunk = new Uint8Array(1024 * 1024);
    chunk.set(VALID_WASM, 0);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 16 * 1024 * 1024) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
        sent += chunk.byteLength;
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-length": "1024" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);

  const { handleRequest } = createRequestHandler();
  const res = await handleRequest(new Request("https://plugins.dprint.dev/thirdparty/spoofed-1.0.0.wasm"));
  expect(res.status).toEqual(413);
});

it("streams trusted >16MB latest wasm and handles R2 put errors without deadlocking", async () => {
  const size = 17 * 1024 * 1024;
  function makeStreamResponse() {
    let remaining = size;
    const chunk = new Uint8Array(1024 * 1024);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (remaining <= 0) {
          controller.close();
          return;
        }
        const toSend = Math.min(remaining, chunk.byteLength);
        controller.enqueue(toSend === chunk.byteLength ? chunk : chunk.subarray(0, toSend));
        remaining -= toSend;
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "application/octet-stream", "content-length": String(size) },
    });
  }

  vi.stubGlobal("fetch", vi.fn(async () => makeStreamResponse()));

  const waitUntilPromises: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      waitUntilPromises.push(p);
    },
  } as unknown as ExecutionContext;

  const { handleRequest } = createRequestHandler();

  // 1) trusted latest wasm > 16MB streams without deadlocking
  const latestRes = await handleRequest(
    new Request("https://plugins.dprint.dev/dprint/dprint-plugin-typescript-latest.wasm"),
    ctx,
  );
  expect(latestRes.status).toEqual(200);
  expect((await latestRes.arrayBuffer()).byteLength).toEqual(size);

  // 2) R2 put throwing during streaming still lets client read full stream cleanly
  vi.spyOn(env.PLUGIN_CACHE, "put").mockRejectedValueOnce(new Error("R2 down"));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const failedR2Res = await handleRequest(
    new Request("https://plugins.dprint.dev/dprint/dprint-plugin-prettier/9.9.7/asset/r2fail.zip"),
    ctx,
  );
  expect(failedR2Res.status).toEqual(200);
  expect((await failedR2Res.arrayBuffer()).byteLength).toEqual(size);
  await Promise.all(waitUntilPromises);
});

it("proxies approved latest non-wasm without R2 caching and handles concurrent 404s cleanly", async () => {
  let fetchCount = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    fetchCount++;
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/releases/latest/download/plugin.json")) {
      return new Response(`{"schemaVersion":2}`, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found html", { status: 404, headers: { "content-type": "text/html" } });
  });
  vi.stubGlobal("fetch", fetchMock);

  const { handleRequest } = createRequestHandler();

  const latestJson = await handleRequest(
    new Request("https://plugins.dprint.dev/dprint/dprint-plugin-prettier-latest.json"),
  );
  expect(latestJson.status).toEqual(200);
  expect(await latestJson.text()).toEqual(`{"schemaVersion":2}`);
  expect(await env.PLUGIN_CACHE.get("dprint/dprint-plugin-prettier/releases/latest/download/plugin.json"))
    .toEqual(null);

  // concurrent 404s share plain-text response without sharing an I/O stream
  fetchCount = 0;
  const [r1, r2] = await Promise.all([
    handleRequest(new Request("https://plugins.dprint.dev/typescript-0.0.0.wasm")),
    handleRequest(new Request("https://plugins.dprint.dev/typescript-0.0.0.wasm")),
  ]);
  expect(r1.status).toEqual(404);
  expect(r2.status).toEqual(404);
  expect(r1.headers.get("content-type")).toEqual("text/plain; charset=utf-8");
  expect(await r1.text()).toEqual("Not Found");
  expect(await r2.text()).toEqual("Not Found");
  expect(fetchCount).toEqual(1);
});

it("does not let untrusted wasm evict trusted plugins from memoryCache", async () => {
  let trustedFetchCount = 0;
  const bigWasm = new Uint8Array(9 * 1024 * 1024);
  bigWasm.set(VALID_WASM, 0);

  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://api.github.com/")) {
      return new Response(null, { status: 404 });
    }
    if (url.includes("/dprint/dprint-plugin-typescript/")) {
      trustedFetchCount++;
      return new Response(VALID_WASM, { status: 200 });
    }
    return new Response(bigWasm, { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);

  const { handleRequest } = createRequestHandler();

  // warm trusted entry in memoryCache
  const r1 = await handleRequest(new Request("https://plugins.dprint.dev/typescript-88.88.88.wasm"));
  expect(r1.status).toEqual(200);
  expect(trustedFetchCount).toEqual(1);

  // fetch three 9MB untrusted wasm files (27MB > 24MB memoryCache limit)
  for (let i = 0; i < 3; i++) {
    const res = await handleRequest(new Request(`https://plugins.dprint.dev/attacker/p${i}-1.0.0.wasm`));
    expect(res.status).toEqual(200);
    await res.arrayBuffer();
  }

  // trusted entry must still be served from memoryCache without touching R2 or GitHub
  const r2GetSpy = vi.spyOn(env.PLUGIN_CACHE, "get");
  const r2 = await handleRequest(new Request("https://plugins.dprint.dev/typescript-88.88.88.wasm"));
  expect(r2.status).toEqual(200);
  expect(trustedFetchCount).toEqual(1);
  expect(r2GetSpy).not.toHaveBeenCalled();
});
