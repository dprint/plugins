import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { createRequestHandler } from "./handleRequest.js";
import { getSchemaPluginInfo } from "./schemaPluginInfo.js";
import { resetGitHubStateForTesting } from "./utils/github.js";

const VALID_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetGitHubStateForTesting();
});

it("derives safe Content-Type and sets CSP sandbox + nosniff on proxied assets even when upstream or R2 sends text/html", async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (url.endsWith(".wasm")) {
      return new Response(method === "HEAD" ? null : VALID_WASM, {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-length": String(VALID_WASM.byteLength),
        },
      });
    }
    return new Response(method === "HEAD" ? null : "<svg onload=alert(1)>", {
      status: 200,
      headers: {
        "content-type": "image/svg+xml",
        "content-length": "21",
      },
    });
  });
  vi.stubGlobal("fetch", fetchMock);

  const { handleRequest } = createRequestHandler();

  // untrusted wasm claiming text/html must be served as application/wasm with sandbox + nosniff
  const wasmRes = await handleRequest(new Request("https://plugins.dprint.dev/someone/dprint-plugin-xss-1.0.0.wasm"));
  expect(wasmRes.status).toEqual(200);
  expect(wasmRes.headers.get("content-type")).toEqual("application/wasm");
  expect(wasmRes.headers.get("content-security-policy")).toEqual("sandbox");
  expect(wasmRes.headers.get("x-content-type-options")).toEqual("nosniff");
  await wasmRes.arrayBuffer();

  // HEAD on upstream claiming image/svg+xml gets derived octet-stream + sandbox + nosniff
  const headAsset = await handleRequest(
    new Request("https://plugins.dprint.dev/dprint/dprint-plugin-prettier/9.9.1/asset/payload.svg", {
      method: "HEAD",
    }),
  );
  expect(headAsset.status).toEqual(200);
  expect(headAsset.headers.get("content-type")).toEqual("application/octet-stream");
  expect(headAsset.headers.get("content-security-policy")).toEqual("sandbox");
  expect(headAsset.headers.get("x-content-type-options")).toEqual("nosniff");

  // pre-existing R2 entry with text/html httpMetadata must still be served with derived Content-Type
  await env.PLUGIN_CACHE.put(
    "dprint/dprint-plugin-prettier/releases/download/9.9.2/payload.html",
    new TextEncoder().encode("<h1>xss</h1>"),
    { httpMetadata: { contentType: "text/html" } },
  );
  // run HEAD before GET so it hits r2Head directly rather than edge cache
  const r2HeadSpy = vi.spyOn(env.PLUGIN_CACHE, "head");
  const r2GetSpy = vi.spyOn(env.PLUGIN_CACHE, "get");
  const r2Head = await createRequestHandler().handleRequest(
    new Request("https://plugins.dprint.dev/dprint/dprint-plugin-prettier/9.9.2/asset/payload.html", {
      method: "HEAD",
    }),
  );
  expect(r2Head.status).toEqual(200);
  expect(r2Head.headers.get("content-type")).toEqual("application/octet-stream");
  expect(r2Head.headers.get("content-security-policy")).toEqual("sandbox");
  expect(r2Head.headers.get("x-content-type-options")).toEqual("nosniff");
  expect(r2HeadSpy).toHaveBeenCalledTimes(1);
  expect(r2GetSpy).not.toHaveBeenCalled();

  const r2Get = await handleRequest(
    new Request("https://plugins.dprint.dev/dprint/dprint-plugin-prettier/9.9.2/asset/payload.html"),
  );
  expect(r2Get.status).toEqual(200);
  expect(r2Get.headers.get("content-type")).toEqual("application/octet-stream");
  expect(r2Get.headers.get("content-security-policy")).toEqual("sandbox");
  expect(r2Get.headers.get("x-content-type-options")).toEqual("nosniff");
  await r2Get.arrayBuffer();

  // case-insensitive extension matching (.WASM, .JSON, .EXE-PLUGIN)
  const upperCases: Array<{ asset: string; expectedType: string }> = [
    { asset: "Plugin.WASM", expectedType: "application/wasm" },
    { asset: "Plugin.JSON", expectedType: "application/json; charset=utf-8" },
    { asset: "Plugin.EXE-PLUGIN", expectedType: "application/json; charset=utf-8" },
  ];
  for (const { asset, expectedType } of upperCases) {
    const res = await handleRequest(
      new Request(`https://plugins.dprint.dev/dprint/dprint-plugin-prettier/9.9.3/asset/${asset}`, {
        method: "HEAD",
      }),
    );
    expect(res.status).toEqual(200);
    expect(res.headers.get("content-type")).toEqual(expectedType);
    expect(res.headers.get("content-security-policy")).toEqual("sandbox");
    expect(res.headers.get("x-content-type-options")).toEqual("nosniff");
  }
});

it("sanitizes stale pre-populated edge cache entries and persists safe JSON content-type for schemas", async () => {
  const defaultCache = (caches as unknown as { default?: Cache }).default;
  expect(defaultCache).toBeDefined();

  // stale asset entry cached with text/html and no security headers
  const staleGithubUrl = "https://github.com/dprint/dprint-plugin-prettier/releases/download/9.9.4/stale.html";
  const staleAssetKey = new Request(
    `https://plugins.dprint.dev/__cache/plugin/${encodeURIComponent(staleGithubUrl)}`,
    { method: "GET" },
  );
  await defaultCache!.put(
    staleAssetKey,
    new Response("<script>alert(1)</script>", {
      status: 200,
      headers: {
        "content-type": "text/html",
        "Access-Control-Allow-Origin": "https://dprint.dev",
        "cache-control": "public, max-age=3600",
      },
    }),
  );

  const staleAssetHead = await createRequestHandler().handleRequest(
    new Request("https://plugins.dprint.dev/dprint/dprint-plugin-prettier/9.9.4/asset/stale.html", { method: "HEAD" }),
  );
  expect(staleAssetHead.status).toEqual(200);
  expect(staleAssetHead.headers.get("content-type")).toEqual("application/octet-stream");
  expect(staleAssetHead.headers.get("content-security-policy")).toEqual("sandbox");
  expect(staleAssetHead.headers.get("x-content-type-options")).toEqual("nosniff");

  const staleAssetGet = await createRequestHandler().handleRequest(
    new Request("https://plugins.dprint.dev/dprint/dprint-plugin-prettier/9.9.4/asset/stale.html"),
  );
  expect(staleAssetGet.status).toEqual(200);
  expect(staleAssetGet.headers.get("content-type")).toEqual("application/octet-stream");
  expect(staleAssetGet.headers.get("content-security-policy")).toEqual("sandbox");
  expect(staleAssetGet.headers.get("x-content-type-options")).toEqual("nosniff");
  await staleAssetGet.text();

  // stale home entry cached without security headers
  const homeKey = new Request("https://plugins.dprint.dev/", { method: "GET" });
  await defaultCache!.put(
    homeKey,
    new Response("<!DOCTYPE html><html></html>", {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "public, max-age=60",
      },
    }),
  );
  try {
    const staleHome = await createRequestHandler().handleRequest(new Request("https://plugins.dprint.dev/"));
    expect(staleHome.status).toEqual(200);
    expect(staleHome.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(staleHome.headers.get("x-frame-options")).toEqual("DENY");
    expect(staleHome.headers.get("referrer-policy")).toEqual("strict-origin-when-cross-origin");
    expect(staleHome.headers.get("x-content-type-options")).toEqual("nosniff");
    await staleHome.text();
  } finally {
    await defaultCache!.delete(homeKey);
  }

  // schemaPluginInfo persists application/json; charset=utf-8 to R2 even if upstream sends text/html
  const schemaUrl = "https://github.com/dprint/dprint-plugin-typescript/releases/download/9.9.5/schema.json";
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(JSON.stringify({ "x-plugin": { description: "TS", configKey: "typescript" } }), {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      })
    ),
  );
  const info = await getSchemaPluginInfo(schemaUrl);
  expect(info?.configKey).toEqual("typescript");
  const r2HeadObj = await env.PLUGIN_CACHE.head("dprint/dprint-plugin-typescript/releases/download/9.9.5/schema.json");
  expect(r2HeadObj?.httpMetadata?.contentType).toEqual("application/json; charset=utf-8");
});

it("serves /home.js and sets strict CSP and security headers on / without inline scripts", async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://api.github.com/")) {
      return new Response(
        JSON.stringify([{
          tag_name: "0.1.0",
          draft: false,
          prerelease: false,
          assets: [{ name: "plugin.wasm", digest: null }],
        }]),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.startsWith("https://registry.npmjs.org/")) {
      return new Response(null, { status: 404 });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);

  const { handleRequest } = createRequestHandler();

  const scriptRes = await handleRequest(new Request("https://plugins.dprint.dev/home.js"));
  expect(scriptRes.status).toEqual(200);
  expect(scriptRes.headers.get("content-type")).toEqual("text/javascript; charset=utf-8");
  expect(scriptRes.headers.get("cache-control")).toEqual("public, max-age=86400");
  expect(scriptRes.headers.get("x-content-type-options")).toEqual("nosniff");
  const scriptBody = await scriptRes.text();
  expect(scriptBody).toContain("plugin-search");
  expect(scriptBody).toContain("copy-button");

  const homeRes = await handleRequest(new Request("https://plugins.dprint.dev/"));
  expect(homeRes.status).toEqual(200);
  const csp = homeRes.headers.get("content-security-policy") ?? "";
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("script-src 'self'");
  expect(csp).not.toContain("unsafe-inline");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(homeRes.headers.get("x-frame-options")).toEqual("DENY");
  expect(homeRes.headers.get("referrer-policy")).toEqual("strict-origin-when-cross-origin");
  expect(homeRes.headers.get("x-content-type-options")).toEqual("nosniff");
  const html = await homeRes.text();
  expect(html).toContain(`<script src="/home.js" defer></script>`);
  expect(html).not.toContain("<script>");

  // verify edge-cached home response also carries security headers
  const cachedHome = await createRequestHandler().handleRequest(new Request("https://plugins.dprint.dev/"));
  expect(cachedHome.status).toEqual(200);
  expect(cachedHome.headers.get("content-security-policy")).toEqual(csp);
  expect(cachedHome.headers.get("x-frame-options")).toEqual("DENY");
  expect(cachedHome.headers.get("x-content-type-options")).toEqual("nosniff");
  await cachedHome.text();
});

it("sets X-Content-Type-Options: nosniff on static, redirect, preflight, and error responses", async () => {
  const { handleRequest } = createRequestHandler();

  const responses = [
    await handleRequest(new Request("https://plugins.dprint.dev/robots.txt")),
    await handleRequest(new Request("https://plugins.dprint.dev/style.css")),
    await handleRequest(new Request("https://plugins.dprint.dev/nonexistent-route")),
    await handleRequest(new Request("https://plugins.dprint.dev/robots.txt", { method: "POST" })),
    await handleRequest(new Request("https://plugins.dprint.dev/info.json", { method: "OPTIONS" })),
    await handleRequest(new Request("https://plugins.dprint.dev/prettier-0.50.0.json")),
  ];

  for (const res of responses) {
    expect(res.headers.get("x-content-type-options")).toEqual("nosniff");
    await res.body?.cancel();
  }
});
