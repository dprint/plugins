import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { createRequestHandler } from "./handleRequest.js";
import { resetGitHubStateForTesting } from "./utils/github.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetGitHubStateForTesting();
});

it("serves curated community versioned schemas directly with CORS, JSON content-type, and R2 caching", async () => {
  const joltSchema = JSON.stringify({ "$schema": "http://json-schema.org/draft-07/schema#", "properties": {} });
  const malvaSchema = JSON.stringify({ "type": "object", "properties": { "printWidth": { "type": "number" } } });
  const requestedUrls: string[] = [];

  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    requestedUrls.push(url);
    if (url === "https://github.com/sargunv/jolt/releases/download/0.20261215.0/dprint-schema.json") {
      return new Response(joltSchema, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }
    if (url === "https://github.com/g-plane/malva/releases/download/v0.15.2/schema.json") {
      return new Response(malvaSchema, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);

  const { handleRequest } = createRequestHandler();

  const joltRes = await handleRequest(
    new Request("https://plugins.dprint.dev/sargunv/jolt/0.20261215.0/schema.json"),
  );
  expect(joltRes.status).toEqual(200);
  expect(joltRes.headers.get("access-control-allow-origin")).toEqual("https://dprint.dev");
  expect(joltRes.headers.get("vary")).toEqual("Origin");
  expect(joltRes.headers.get("content-type")).toEqual("application/json; charset=utf-8");
  expect(joltRes.headers.get("cache-control")).toEqual("public, max-age=31536000, immutable");
  expect(await joltRes.text()).toEqual(joltSchema);

  const joltR2 = await env.PLUGIN_CACHE.get("sargunv/jolt/releases/download/0.20261215.0/dprint-schema.json");
  expect(joltR2).not.toEqual(null);
  expect(joltR2?.httpMetadata?.contentType).toEqual("application/json; charset=utf-8");
  expect(await joltR2?.text()).toEqual(joltSchema);

  const malvaRes = await handleRequest(
    new Request("https://plugins.dprint.dev/g-plane/malva/v0.15.2/schema.json"),
  );
  expect(malvaRes.status).toEqual(200);
  expect(malvaRes.headers.get("access-control-allow-origin")).toEqual("https://dprint.dev");
  expect(malvaRes.headers.get("vary")).toEqual("Origin");
  expect(malvaRes.headers.get("content-type")).toEqual("application/json; charset=utf-8");
  expect(malvaRes.headers.get("cache-control")).toEqual("public, max-age=31536000, immutable");
  expect(await malvaRes.text()).toEqual(malvaSchema);

  const malvaR2 = await env.PLUGIN_CACHE.get("g-plane/malva/releases/download/v0.15.2/schema.json");
  expect(malvaR2).not.toEqual(null);
  expect(malvaR2?.httpMetadata?.contentType).toEqual("application/json; charset=utf-8");
  expect(await malvaR2?.text()).toEqual(malvaSchema);

  expect(requestedUrls).toEqual([
    "https://github.com/sargunv/jolt/releases/download/0.20261215.0/dprint-schema.json",
    "https://github.com/g-plane/malva/releases/download/v0.15.2/schema.json",
  ]);
});

it("serves curated community latest schemas directly with CORS and without R2 caching", async () => {
  const latestSchema = JSON.stringify({ "type": "object", "title": "jolt-latest" });
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "https://github.com/sargunv/jolt/releases/latest/download/dprint-schema.json") {
      return new Response(latestSchema, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);

  const { handleRequest } = createRequestHandler();
  const res = await handleRequest(new Request("https://plugins.dprint.dev/sargunv/jolt/latest/schema.json"));
  expect(res.status).toEqual(200);
  expect(res.headers.get("access-control-allow-origin")).toEqual("https://dprint.dev");
  expect(res.headers.get("vary")).toEqual("Origin");
  expect(res.headers.get("content-type")).toEqual("application/json; charset=utf-8");
  expect(res.headers.get("cache-control")).toEqual("public, max-age=300, stale-while-revalidate=60");
  expect(await res.text()).toEqual(latestSchema);

  expect(await env.PLUGIN_CACHE.get("sargunv/jolt/releases/latest/download/dprint-schema.json")).toEqual(null);
});

it("serves dprint org versioned and legacy schemas directly with CORS and R2 caching", async () => {
  const tsSchema = JSON.stringify({ "type": "object", "title": "typescript" });
  const legacyTsSchema = JSON.stringify({ "type": "object", "title": "typescript-legacy" });
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "https://github.com/dprint/dprint-plugin-typescript/releases/download/1.2.3/schema.json") {
      return new Response(tsSchema, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }
    if (url === "https://github.com/dprint/dprint-plugin-typescript/releases/download/0.52.1/schema.json") {
      return new Response(legacyTsSchema, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);

  const { handleRequest } = createRequestHandler();

  const res = await handleRequest(new Request("https://plugins.dprint.dev/dprint/typescript/1.2.3/schema.json"));
  expect(res.status).toEqual(200);
  expect(res.headers.get("access-control-allow-origin")).toEqual("https://dprint.dev");
  expect(res.headers.get("vary")).toEqual("Origin");
  expect(res.headers.get("content-type")).toEqual("application/json; charset=utf-8");
  expect(res.headers.get("cache-control")).toEqual("public, max-age=31536000, immutable");
  expect(await res.text()).toEqual(tsSchema);

  const r2Obj = await env.PLUGIN_CACHE.get("dprint/dprint-plugin-typescript/releases/download/1.2.3/schema.json");
  expect(r2Obj).not.toEqual(null);
  expect(await r2Obj?.text()).toEqual(tsSchema);

  const legacyRes = await handleRequest(new Request("https://plugins.dprint.dev/schemas/typescript-0.52.1.json"));
  expect(legacyRes.status).toEqual(200);
  expect(legacyRes.headers.get("access-control-allow-origin")).toEqual("https://dprint.dev");
  expect(legacyRes.headers.get("vary")).toEqual("Origin");
  expect(legacyRes.headers.get("content-type")).toEqual("application/json; charset=utf-8");
  expect(legacyRes.headers.get("cache-control")).toEqual("public, max-age=31536000, immutable");
  expect(await legacyRes.text()).toEqual(legacyTsSchema);

  const legacyR2 = await env.PLUGIN_CACHE.get("dprint/dprint-plugin-typescript/releases/download/0.52.1/schema.json");
  expect(legacyR2).not.toEqual(null);
  expect(await legacyR2?.text()).toEqual(legacyTsSchema);
});

it("echoes localhost Origin with private no-store while keeping canonical edge cache", async () => {
  const schemaBody = JSON.stringify({ "type": "object", "title": "localhost-test" });
  let fetchCount = 0;
  const fetchMock = vi.fn(async () => {
    fetchCount++;
    return new Response(schemaBody, {
      status: 200,
      headers: { "content-type": "application/octet-stream" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);

  const handler1 = createRequestHandler();
  const localCold = await handler1.handleRequest(
    new Request("https://plugins.dprint.dev/g-plane/malva/v0.99.1/schema.json", {
      headers: { origin: "http://localhost:3000" },
    }),
  );
  expect(localCold.status).toEqual(200);
  expect(localCold.headers.get("access-control-allow-origin")).toEqual("http://localhost:3000");
  expect(localCold.headers.get("vary")).toEqual("Origin");
  expect(localCold.headers.get("content-type")).toEqual("application/json; charset=utf-8");
  expect(localCold.headers.get("cache-control")).toEqual("private, no-store");
  expect(await localCold.text()).toEqual(schemaBody);

  // cold isolate serves canonical entry from edge cache for production requests
  const handler2 = createRequestHandler();
  const prodHit = await handler2.handleRequest(
    new Request("https://plugins.dprint.dev/g-plane/malva/v0.99.1/schema.json", {
      headers: { origin: "https://dprint.dev" },
    }),
  );
  expect(prodHit.status).toEqual(200);
  expect(prodHit.headers.get("access-control-allow-origin")).toEqual("https://dprint.dev");
  expect(prodHit.headers.get("cache-control")).toEqual("public, max-age=31536000, immutable");
  expect(prodHit.headers.get("content-type")).toEqual("application/json; charset=utf-8");
  expect(await prodHit.text()).toEqual(schemaBody);

  const localEdgeHit = await handler2.handleRequest(
    new Request("https://plugins.dprint.dev/g-plane/malva/v0.99.1/schema.json", {
      headers: { origin: "http://localhost:3000" },
    }),
  );
  expect(localEdgeHit.status).toEqual(200);
  expect(localEdgeHit.headers.get("access-control-allow-origin")).toEqual("http://localhost:3000");
  expect(localEdgeHit.headers.get("cache-control")).toEqual("private, no-store");
  expect(await localEdgeHit.text()).toEqual(schemaBody);
  expect(fetchCount).toEqual(1);
});

it("redirects untrusted third-party versioned and latest schemas directly to GitHub without R2 caching", async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://api.github.com/")) {
      return new Response(null, { status: 404 });
    }
    throw new Error(`Unexpected upstream download: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);

  const { handleRequest } = createRequestHandler();

  const versionedRes = await handleRequest(
    new Request("https://plugins.dprint.dev/someone/some-repo/1.0.0/schema.json"),
  );
  expect(versionedRes.status).toEqual(302);
  expect(versionedRes.headers.get("location")).toEqual(
    "https://github.com/someone/some-repo/releases/download/1.0.0/schema.json",
  );
  expect(versionedRes.headers.get("access-control-allow-origin")).toEqual("https://dprint.dev");
  expect(versionedRes.headers.get("vary")).toEqual("Origin");
  expect(versionedRes.headers.get("cache-control")).toEqual("public, max-age=3600");
  expect(await env.PLUGIN_CACHE.get("someone/some-repo/releases/download/1.0.0/schema.json")).toEqual(null);

  const latestRes = await handleRequest(
    new Request("https://plugins.dprint.dev/someone/some-repo/latest/schema.json"),
  );
  expect(latestRes.status).toEqual(302);
  expect(latestRes.headers.get("location")).toEqual(
    "https://github.com/someone/some-repo/releases/latest/download/schema.json",
  );
  expect(latestRes.headers.get("access-control-allow-origin")).toEqual("https://dprint.dev");
  expect(latestRes.headers.get("vary")).toEqual("Origin");
  expect(latestRes.headers.get("cache-control")).toEqual("public, max-age=300");
  expect(await env.PLUGIN_CACHE.get("someone/some-repo/releases/latest/download/schema.json")).toEqual(null);
});

it("redirects versioned process plugins to /asset/ and returns plain-text 404s for missing schemas", async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/releases/download/99.99.99/dprint-schema.json")) {
      return new Response("Not Found", { status: 404, headers: { "content-type": "text/html" } });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);

  const handler1 = createRequestHandler();

  const processRes = await handler1.handleRequest(
    new Request("https://plugins.dprint.dev/prettier-0.7.0.json"),
  );
  expect(processRes.status).toEqual(302);
  expect(processRes.headers.get("location")).toEqual(
    "https://plugins.dprint.dev/dprint/dprint-plugin-prettier/0.7.0/asset/plugin.json",
  );
  expect(processRes.headers.get("access-control-allow-origin")).toEqual("https://dprint.dev");

  const missingCold = await handler1.handleRequest(
    new Request("https://plugins.dprint.dev/sargunv/jolt/99.99.99/schema.json"),
  );
  expect(missingCold.status).toEqual(404);
  expect(missingCold.headers.get("content-type")).toEqual("text/plain; charset=utf-8");
  expect(missingCold.headers.get("cache-control")).toEqual("public, max-age=60");
  expect(await missingCold.text()).toEqual("Not Found");
  expect(await env.PLUGIN_CACHE.get("sargunv/jolt/releases/download/99.99.99/dprint-schema.json")).toEqual(null);

  const handler2 = createRequestHandler();
  const missingCached = await handler2.handleRequest(
    new Request("https://plugins.dprint.dev/sargunv/jolt/99.99.99/schema.json"),
  );
  expect(missingCached.status).toEqual(404);
  expect(missingCached.headers.get("content-type")).toEqual("text/plain; charset=utf-8");
  expect(await missingCached.text()).toEqual("Not Found");
});

it("serves JSON content-type for schemas cached with application/octet-stream", async () => {
  const cachedSchema = JSON.stringify({ "type": "object", "title": "from-r2" });
  await env.PLUGIN_CACHE.put(
    "g-plane/markup_fmt/releases/download/v0.25.0/schema.json",
    cachedSchema,
    { httpMetadata: { contentType: "application/octet-stream" } },
  );

  const assetSchema = JSON.stringify({ "type": "object", "title": "from-asset-edge" });
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "https://github.com/dprint/dprint-plugin-typescript/releases/download/9.8.7/schema.json") {
      return new Response(assetSchema, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);

  const handler1 = createRequestHandler();
  const fromR2 = await handler1.handleRequest(
    new Request("https://plugins.dprint.dev/g-plane/markup_fmt/v0.25.0/schema.json"),
  );
  expect(fromR2.status).toEqual(200);
  expect(fromR2.headers.get("content-type")).toEqual("application/json; charset=utf-8");
  expect(await fromR2.text()).toEqual(cachedSchema);

  // warm edge and memory cache via /asset/ with octet-stream first
  const assetRes = await handler1.handleRequest(
    new Request("https://plugins.dprint.dev/dprint/dprint-plugin-typescript/9.8.7/asset/schema.json"),
  );
  expect(assetRes.status).toEqual(200);
  expect(new TextDecoder().decode(await assetRes.arrayBuffer())).toEqual(assetSchema);

  // memory cache hit via schema route still gets JSON content-type
  const schemaMemHit = await handler1.handleRequest(
    new Request("https://plugins.dprint.dev/dprint/typescript/9.8.7/schema.json"),
  );
  expect(schemaMemHit.status).toEqual(200);
  expect(schemaMemHit.headers.get("content-type")).toEqual("application/json; charset=utf-8");
  expect(await schemaMemHit.text()).toEqual(assetSchema);

  // cold isolate edge cache hit via schema route also gets JSON content-type
  const handler2 = createRequestHandler();
  const schemaEdgeHit = await handler2.handleRequest(
    new Request("https://plugins.dprint.dev/dprint/typescript/9.8.7/schema.json"),
  );
  expect(schemaEdgeHit.status).toEqual(200);
  expect(schemaEdgeHit.headers.get("content-type")).toEqual("application/json; charset=utf-8");
  expect(await schemaEdgeHit.text()).toEqual(assetSchema);
});
