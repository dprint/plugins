import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { createRequestHandler } from "./handleRequest.js";
import { renderHome } from "./home.jsx";
import * as homeView from "./homeView.jsx";
import { isUntrustedRepoRequest } from "./plugins.js";
import { resetGitHubStateForTesting } from "./utils/github.js";

const VALID_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetGitHubStateForTesting();
});

it("identifies untrusted repo requests accurately", () => {
  expect(isUntrustedRepoRequest(new URL("https://plugins.dprint.dev/typescript-0.95.0.wasm"))).toBe(false);
  expect(isUntrustedRepoRequest(new URL("https://plugins.dprint.dev/dprint/malva/latest.json"))).toBe(false);
  expect(isUntrustedRepoRequest(new URL("https://plugins.dprint.dev/g-plane/malva/latest.json"))).toBe(false);
  expect(isUntrustedRepoRequest(new URL("https://plugins.dprint.dev/info.json"))).toBe(false);
  expect(isUntrustedRepoRequest(new URL("https://plugins.dprint.dev/"))).toBe(false);

  expect(isUntrustedRepoRequest(new URL("https://plugins.dprint.dev/attacker/repo/latest.json"))).toBe(true);
  expect(isUntrustedRepoRequest(new URL("https://plugins.dprint.dev/attacker/repo-1.0.0.wasm"))).toBe(true);
  expect(isUntrustedRepoRequest(new URL("https://plugins.dprint.dev/attacker/repo/1.0.0/schema.json"))).toBe(true);
  expect(isUntrustedRepoRequest(new URL("https://plugins.dprint.dev/attacker/repo/1.0.0/asset/a.zip"))).toBe(true);
  expect(isUntrustedRepoRequest(new URL("https://plugins.dprint.dev/dprint/unknown-repo/latest.json"))).toBe(true);
});

it("sets appropriate Cache-Control headers and uses edge cache ignoring query strings", async () => {
  let fetchCount = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    fetchCount++;
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/repos/dprint/dprint/releases/latest")) {
      return new Response(JSON.stringify({ tag_name: "0.50.0" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(VALID_WASM, {
      status: 200,
      headers: { "content-type": "application/wasm" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);

  const { handleRequest } = createRequestHandler();

  const cssRes = await handleRequest(new Request("https://plugins.dprint.dev/style.css"));
  expect(cssRes.headers.get("cache-control")).toEqual("public, max-age=86400");

  const robotsRes = await handleRequest(new Request("https://plugins.dprint.dev/robots.txt"));
  expect(robotsRes.headers.get("cache-control")).toEqual("public, max-age=86400");

  const wasmRes = await handleRequest(new Request("https://plugins.dprint.dev/typescript-77.77.77.wasm"));
  expect(wasmRes.status).toEqual(200);
  expect(wasmRes.headers.get("cache-control")).toEqual("public, max-age=31536000, immutable");
  await wasmRes.arrayBuffer();

  // cold isolate memoryCache serves from caches.default even with a random query string
  const coldHandler = createRequestHandler();
  const r2Spy = vi.spyOn(env.PLUGIN_CACHE, "get");
  const edgeHit = await coldHandler.handleRequest(
    new Request("https://plugins.dprint.dev/typescript-77.77.77.wasm?bust=12345"),
  );
  expect(edgeHit.status).toEqual(200);
  expect(new Uint8Array(await edgeHit.arrayBuffer())).toEqual(VALID_WASM);
  expect(r2Spy).not.toHaveBeenCalled();

  // HEAD request hits edge cache cleanly without a body
  const headHit = await coldHandler.handleRequest(
    new Request("https://plugins.dprint.dev/typescript-77.77.77.wasm", { method: "HEAD" }),
  );
  expect(headHit.status).toEqual(200);
  expect(headHit.body).toEqual(null);

  // localhost origin reflects localhost CORS with private, no-store while keeping edge cache canonical
  const localHit = await coldHandler.handleRequest(
    new Request("https://plugins.dprint.dev/typescript-77.77.77.wasm", {
      headers: { origin: "http://localhost:3000" },
    }),
  );
  expect(localHit.headers.get("access-control-allow-origin")).toEqual("http://localhost:3000");
  expect(localHit.headers.get("cache-control")).toEqual("private, no-store");
  await localHit.arrayBuffer();

  const prodHit = await coldHandler.handleRequest(
    new Request("https://plugins.dprint.dev/typescript-77.77.77.wasm", {
      headers: { origin: "https://dprint.dev" },
    }),
  );
  expect(prodHit.headers.get("access-control-allow-origin")).toEqual("https://dprint.dev");
  expect(prodHit.headers.get("cache-control")).toEqual("public, max-age=31536000, immutable");
  await prodHit.arrayBuffer();

  // cold localhost request on JSON still populates edge cache canonically for subsequent requests
  const cliLocalCold = await handleRequest(
    new Request("https://plugins.dprint.dev/cli.json", {
      headers: { origin: "http://localhost:3000" },
    }),
  );
  expect(cliLocalCold.headers.get("access-control-allow-origin")).toEqual("http://localhost:3000");
  expect(cliLocalCold.headers.get("cache-control")).toEqual("private, no-store");
  expect(await cliLocalCold.text()).toEqual(`{"version":"0.50.0"}`);

  const cliProdHit = await coldHandler.handleRequest(new Request("https://plugins.dprint.dev/cli.json"));
  expect(cliProdHit.headers.get("access-control-allow-origin")).toEqual("https://dprint.dev");
  expect(cliProdHit.headers.get("cache-control")).toEqual("public, max-age=60, stale-while-revalidate=300");
  expect(await cliProdHit.text()).toEqual(`{"version":"0.50.0"}`);

  const cliPretty = await handleRequest(
    new Request("https://plugins.dprint.dev/cli.json?rand=999", {
      headers: { accept: "text/html" },
    }),
  );
  expect(await cliPretty.text()).toEqual(`{\n  "version": "0.50.0"\n}`);
  expect(fetchCount).toEqual(2);
});

it("caches 404 responses in edge cache and ignores query strings for old_redirects.json", async () => {
  let fetchCount = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    fetchCount++;
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/releases/download/0.62.1/typescript.wasm")) {
      return new Response(VALID_WASM, { status: 200, headers: { "content-type": "application/wasm" } });
    }
    return new Response("Not Found", { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);

  const handler1 = createRequestHandler();
  // query string on old_redirects.json URL still resolves to legacy asset name
  const legacyRes = await handler1.handleRequest(
    new Request("https://plugins.dprint.dev/typescript-0.62.1.wasm?query=ignored"),
  );
  expect(legacyRes.status).toEqual(200);
  expect(new Uint8Array(await legacyRes.arrayBuffer())).toEqual(VALID_WASM);

  // plugin 404 is cached in caches.default for subsequent cold handlers
  fetchCount = 0;
  const miss404 = await handler1.handleRequest(new Request("https://plugins.dprint.dev/typescript-0.0.404.wasm"));
  expect(miss404.status).toEqual(404);
  expect(miss404.headers.get("cache-control")).toEqual("public, max-age=60");
  await miss404.text();
  expect(fetchCount).toEqual(1);

  const handler2 = createRequestHandler();
  const hit404 = await handler2.handleRequest(new Request("https://plugins.dprint.dev/typescript-0.0.404.wasm"));
  expect(hit404.status).toEqual(404);
  expect(await hit404.text()).toEqual("Not Found");
  expect(fetchCount).toEqual(1);

  // latest.json 404 does not gain CORS headers on edge cache hit
  const latest404Miss = await handler1.handleRequest(
    new Request("https://plugins.dprint.dev/nobody/missing-cache-test/latest.json"),
  );
  expect(latest404Miss.status).toEqual(404);
  expect(latest404Miss.headers.get("access-control-allow-origin")).toEqual(null);
  await latest404Miss.text();

  const latest404Hit = await handler2.handleRequest(
    new Request("https://plugins.dprint.dev/nobody/missing-cache-test/latest.json"),
  );
  expect(latest404Hit.status).toEqual(404);
  expect(latest404Hit.headers.get("access-control-allow-origin")).toEqual(null);
  await latest404Hit.text();
});

it("memoizes rendered homepage HTML per cached PluginsData reference", async () => {
  const origin = "https://memo-test.dprint.dev";
  await env.PLUGIN_CACHE.put(
    `info-cache/${encodeURIComponent(origin)}.json`,
    JSON.stringify({ latest: [] }),
    { httpMetadata: { contentType: "application/json; charset=utf-8" } },
  );

  const renderSpy = vi.spyOn(homeView, "renderHomeHtml");
  const html1 = await renderHome(origin);
  const html2 = await renderHome(origin);
  expect(html1).toEqual(html2);
  expect(renderSpy).toHaveBeenCalledTimes(1);
});

it("enforces rate limiting via Cloudflare RateLimit bindings when cf-connecting-ip is present", async () => {
  const { handleRequest } = createRequestHandler();

  expect(env.UNTRUSTED_REPO_RATE_LIMITER).toBeDefined();
  vi.spyOn(env.UNTRUSTED_REPO_RATE_LIMITER!, "limit").mockResolvedValueOnce({ success: false });
  const untrustedRes = await handleRequest(
    new Request("https://plugins.dprint.dev/attacker/repo/latest.json", {
      headers: { "cf-connecting-ip": "198.51.100.10" },
    }),
  );
  expect(untrustedRes.status).toEqual(429);
  expect(untrustedRes.headers.get("cache-control")).toEqual("no-store");

  expect(env.GENERAL_RATE_LIMITER).toBeDefined();
  vi.spyOn(env.GENERAL_RATE_LIMITER!, "limit").mockResolvedValueOnce({ success: false });
  const generalRes = await handleRequest(
    new Request("https://plugins.dprint.dev/robots.txt", {
      headers: { "cf-connecting-ip": "198.51.100.11" },
    }),
  );
  expect(generalRes.status).toEqual(429);
  expect(generalRes.headers.get("cache-control")).toEqual("no-store");
});
