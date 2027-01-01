import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { createRequestHandler } from "../handleRequest.js";
import { buildDownloadCountsQuery } from "./analytics.js";
import { resetGitHubStateForTesting } from "./github.js";

const VALID_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetGitHubStateForTesting();
});

it("filters analytics SQL to deduplicated validated plugin keys and fails closed when empty", () => {
  const query = buildDownloadCountsQuery([
    "dprint/dprint-plugin-typescript",
    "DPRINT/dprint-plugin-typescript",
    "G-Plane/Malva",
    "bad'; DROP TABLE x; --/repo",
  ]);
  expect(query).toContain("SELECT lower(index1) AS plugin");
  expect(query).toContain("lower(index1) IN ('dprint/dprint-plugin-typescript', 'g-plane/malva')");
  expect(query).not.toContain("DROP TABLE");
  expect(query).toContain("ORDER BY downloads DESC LIMIT 10000");

  // empty or all-invalid allowlists fail closed instead of dropping the WHERE filter
  expect(buildDownloadCountsQuery([])).toContain("AND 1 = 0");
  expect(buildDownloadCountsQuery(["invalid; key"])).toContain("AND 1 = 0");
});

it("only records analytics for successful GET requests on curated plugin files", async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://api.github.com/")) {
      return new Response(null, { status: 404 });
    }
    if (url.includes("/0.0.404/")) {
      return new Response("Not Found", { status: 404 });
    }
    if (url.endsWith("/schema.json")) {
      return new Response(`{"type":"object"}`, { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(VALID_WASM, { status: 200, headers: { "content-type": "application/wasm" } });
  });
  vi.stubGlobal("fetch", fetchMock);

  const analyticsSpy = vi.spyOn(env.DPRINT_PLUGIN_DOWNLOAD_ANALYTICS, "writeDataPoint");
  const { handleRequest } = createRequestHandler();

  // 404 (cold and edge-cached) does not record analytics
  const missingCold = await handleRequest(new Request("https://plugins.dprint.dev/typescript-0.0.404.wasm"));
  expect(missingCold.status).toEqual(404);
  await missingCold.text();
  const missingEdgeHit = await createRequestHandler().handleRequest(
    new Request("https://plugins.dprint.dev/typescript-0.0.404.wasm"),
  );
  expect(missingEdgeHit.status).toEqual(404);
  await missingEdgeHit.text();

  // untrusted third-party repo does not record analytics
  const thirdParty = await handleRequest(new Request("https://plugins.dprint.dev/random-org/plugin-1.0.0.wasm"));
  expect(thirdParty.status).toEqual(200);
  await thirdParty.arrayBuffer();

  // non-GET requests (HEAD, POST) do not record analytics
  const headRes = await handleRequest(
    new Request("https://plugins.dprint.dev/typescript-55.55.55.wasm", { method: "HEAD" }),
  );
  expect(headRes.status).toEqual(200);
  await headRes.body?.cancel();

  const postRes = await handleRequest(
    new Request("https://plugins.dprint.dev/typescript-55.55.55.wasm", { method: "POST" }),
  );
  expect(postRes.status).toEqual(200);
  await postRes.arrayBuffer();

  // non-plugin assets (.zip) and schemas (both /asset/ and direct schema routes) do not record analytics
  const zipRes = await handleRequest(
    new Request("https://plugins.dprint.dev/dprint/dprint-plugin-prettier/1.0.0/asset/binary.zip"),
  );
  expect(zipRes.status).toEqual(200);
  await zipRes.arrayBuffer();

  const schemaAssetRes = await handleRequest(
    new Request("https://plugins.dprint.dev/dprint/dprint-plugin-typescript/1.0.0/asset/schema.json"),
  );
  expect(schemaAssetRes.status).toEqual(200);
  await schemaAssetRes.arrayBuffer();

  const directSchemaRes = await handleRequest(
    new Request("https://plugins.dprint.dev/dprint/dprint-plugin-typescript/1.0.0/schema.json"),
  );
  expect(directSchemaRes.status).toEqual(200);
  await directSchemaRes.text();

  expect(analyticsSpy).not.toHaveBeenCalled();

  // fresh URL populates edge cache on GET and records analytics on cold fetch and edge-cache hit
  const getCold = await createRequestHandler().handleRequest(
    new Request("https://plugins.dprint.dev/typescript-55.55.56.wasm"),
  );
  expect(getCold.status).toEqual(200);
  await getCold.arrayBuffer();
  expect(analyticsSpy).toHaveBeenCalledTimes(1);
  expect(analyticsSpy).toHaveBeenLastCalledWith({
    indexes: ["dprint/dprint-plugin-typescript"],
    blobs: ["55.55.56"],
    doubles: [1],
  });

  fetchMock.mockClear();
  const r2Spy = vi.spyOn(env.PLUGIN_CACHE, "get");

  // HEAD hitting edge cache does not record analytics
  const headEdgeHit = await createRequestHandler().handleRequest(
    new Request("https://plugins.dprint.dev/typescript-55.55.56.wasm", { method: "HEAD" }),
  );
  expect(headEdgeHit.status).toEqual(200);
  expect(headEdgeHit.body).toEqual(null);
  expect(analyticsSpy).toHaveBeenCalledTimes(1);
  expect(r2Spy).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();

  // GET hitting edge cache records analytics without touching R2 or GitHub
  const getEdgeHit = await createRequestHandler().handleRequest(
    new Request("https://plugins.dprint.dev/typescript-55.55.56.wasm"),
  );
  expect(getEdgeHit.status).toEqual(200);
  await getEdgeHit.arrayBuffer();
  expect(analyticsSpy).toHaveBeenCalledTimes(2);
  expect(r2Spy).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});
