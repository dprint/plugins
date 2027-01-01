import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { createRequestHandler, resolvePluginOrSchemaUrl } from "./handleRequest.js";
import { isAssetAllowedRepo, tryResolveAssetUrl, tryResolveLatestJson } from "./plugins.js";
import { resetGitHubStateForTesting } from "./utils/github.js";
import { r2Get, r2Put } from "./utils/r2Cache.js";

const VALID_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetGitHubStateForTesting();
});

it("canonicalizes owner and repo to lowercase while preserving tag and asset casing", async () => {
  expect(isAssetAllowedRepo("DpRiNt", "Dprint-Plugin-Prettier")).toBe(true);
  expect(isAssetAllowedRepo("DrLuckySpin", "Dprint-Plugin-Swift")).toBe(true);

  expect(
    tryResolveAssetUrl(
      new URL("https://plugins.dprint.dev/DrLuckySpin/Dprint-Plugin-Swift/V1.0.0/asset/MyBinary.ZIP"),
    ),
  ).toEqual({
    githubUrl: "https://github.com/drluckyspin/dprint-plugin-swift/releases/download/V1.0.0/MyBinary.ZIP",
    shouldCache: true,
  });

  // mixed case on known repos resolves without any GitHub HEAD call
  const fetchMock = vi.fn(() => {
    throw new Error("Should not hit GitHub API for known repos");
  });
  vi.stubGlobal("fetch", fetchMock);

  expect(
    await resolvePluginOrSchemaUrl(new URL("https://plugins.dprint.dev/TyPeScRiPt-V1.2.3.wasm")),
  ).toEqual("https://github.com/dprint/dprint-plugin-typescript/releases/download/V1.2.3/plugin.wasm");

  expect(
    await resolvePluginOrSchemaUrl(new URL("https://plugins.dprint.dev/DpRiNt/TyPeScRiPt-V1.2.3.wasm")),
  ).toEqual("https://github.com/dprint/dprint-plugin-typescript/releases/download/V1.2.3/plugin.wasm");

  expect(
    await resolvePluginOrSchemaUrl(new URL("https://plugins.dprint.dev/LucaCasonato/MF2-Tools-V0.1.0.wasm")),
  ).toEqual("https://github.com/lucacasonato/mf2-tools/releases/download/V0.1.0/dprint-plugin-mf2.wasm");

  expect(
    await resolvePluginOrSchemaUrl(new URL("https://plugins.dprint.dev/TypeScript-0.62.1.wasm")),
  ).toEqual("https://github.com/dprint/dprint-plugin-typescript/releases/download/0.62.1/typescript.wasm");

  expect(fetchMock).not.toHaveBeenCalled();
});

it("shares R2, memory, and edge cache entries across owner/repo case permutations", async () => {
  // direct r2Put/r2Get normalizes owner/repo casing while keeping tag/asset casing
  await r2Put(
    "https://github.com/DpRiNt/Dprint-Plugin-CaseTest/releases/download/V1.0/Asset.WASM",
    VALID_WASM.buffer.slice(0),
    "application/wasm",
  );
  const exactHit = await r2Get(
    "https://github.com/dprint/dprint-plugin-casetest/releases/download/V1.0/Asset.WASM",
  );
  expect(exactHit).not.toEqual(null);
  await exactHit?.body.cancel();
  // tag/asset casing stays distinct
  const wrongTagCase = await r2Get(
    "https://github.com/dprint/dprint-plugin-casetest/releases/download/v1.0/Asset.WASM",
  );
  expect(wrongTagCase).toEqual(null);

  let fetchCount = 0;
  const fetchMock = vi.fn(async () => {
    fetchCount++;
    return new Response(VALID_WASM, { status: 200, headers: { "content-type": "application/wasm" } });
  });
  vi.stubGlobal("fetch", fetchMock);

  const handler1 = createRequestHandler();
  const r1 = await handler1.handleRequest(new Request("https://plugins.dprint.dev/TyPeScRiPt-66.66.66.wasm"));
  expect(r1.status).toEqual(200);
  await r1.arrayBuffer();
  expect(fetchCount).toEqual(1);

  // different casing and full-repo alias hit the same edge cache on a cold handler
  const handler2 = createRequestHandler();
  const r2Spy = vi.spyOn(env.PLUGIN_CACHE, "get");
  const r2 = await handler2.handleRequest(
    new Request("https://plugins.dprint.dev/DpRiNt/Dprint-Plugin-TypeScript-66.66.66.wasm"),
  );
  expect(r2.status).toEqual(200);
  expect(new Uint8Array(await r2.arrayBuffer())).toEqual(VALID_WASM);
  expect(fetchCount).toEqual(1);
  expect(r2Spy).not.toHaveBeenCalled();
});

it("preserves npm and deprecated metadata for mixed-case latest.json requests", async () => {
  const fetchMock = vi.fn(async () =>
    new Response(
      JSON.stringify([{ tag_name: "1.0.0", draft: false, prerelease: false, assets: [] }]),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  );
  vi.stubGlobal("fetch", fetchMock);

  const tsResult = await tryResolveLatestJson(new URL("https://plugins.dprint.dev/DpRiNt/TyPeScRiPt/latest.json"));
  expect(tsResult).toMatchObject({
    url: "https://plugins.dprint.dev/typescript-1.0.0.wasm",
    npm: { name: "@dprint/typescript" },
  });

  const deprecatedResult = await tryResolveLatestJson(new URL("https://plugins.dprint.dev/KaChIcK/KdL/latest.json"));
  expect(deprecatedResult).toMatchObject({
    url: "https://plugins.dprint.dev/kachick/kdl-1.0.0.wasm",
    deprecated: expect.stringContaining("dprint/dprint-plugin-kdl"),
  });
});

it("canonicalizes GitHub API URLs, latest.json edge cache, redirects, schemas, and analytics keys", async () => {
  const requestedUrls: string[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    requestedUrls.push(url);
    if (url.endsWith("/releases")) {
      return new Response(
        JSON.stringify([{ tag_name: "V2.0.0", draft: false, prerelease: false, assets: [] }]),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(VALID_WASM, { status: 200, headers: { "content-type": "application/wasm" } });
  });
  vi.stubGlobal("fetch", fetchMock);

  // mixed-case schema URL preserves tag casing while lowercasing owner/repo
  expect(
    await resolvePluginOrSchemaUrl(new URL("https://plugins.dprint.dev/DpRiNt/TyPeScRiPt/V1.2.3/schema.json")),
  ).toEqual("https://github.com/dprint/dprint-plugin-typescript/releases/download/V1.2.3/schema.json");

  // mixed-case non-wasm redirect preserves tag casing while lowercasing owner/repo
  const analyticsSpy = vi.spyOn(env.DPRINT_PLUGIN_DOWNLOAD_ANALYTICS, "writeDataPoint");
  const handler1 = createRequestHandler();
  const redirectRes = await handler1.handleRequest(
    new Request("https://plugins.dprint.dev/PrEtTiEr-V0.7.0.json"),
  );
  expect(redirectRes.status).toEqual(302);
  expect(redirectRes.headers.get("location")).toEqual(
    "https://plugins.dprint.dev/dprint/dprint-plugin-prettier/V0.7.0/asset/plugin.json",
  );
  expect(analyticsSpy).not.toHaveBeenCalled();

  // following the redirected plugin.json records analytics with canonical owner/repo and original tag
  const pluginJsonRes = await handler1.handleRequest(
    new Request("https://plugins.dprint.dev/dprint/dprint-plugin-prettier/V0.7.0/asset/plugin.json"),
  );
  expect(pluginJsonRes.status).toEqual(200);
  await pluginJsonRes.arrayBuffer();
  expect(analyticsSpy).toHaveBeenCalledWith({
    indexes: ["dprint/dprint-plugin-prettier"],
    blobs: ["V0.7.0"],
    doubles: [1],
  });

  // mixed-case latest.json calls lowercase GitHub API URL and shares edge cache across permutations
  requestedUrls.length = 0;
  const latest1 = await handler1.handleRequest(new Request("https://plugins.dprint.dev/DpRiNt/JsOn/latest.json"));
  expect(latest1.status).toEqual(200);
  await latest1.text();
  expect(requestedUrls).toEqual(["https://api.github.com/repos/dprint/dprint-plugin-json/releases"]);

  const handler2 = createRequestHandler();
  const latest2 = await handler2.handleRequest(new Request("https://plugins.dprint.dev/dprint/json/latest.json"));
  expect(latest2.status).toEqual(200);
  await latest2.text();
  expect(requestedUrls).toHaveLength(1);
});
