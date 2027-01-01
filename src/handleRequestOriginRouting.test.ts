import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { createRequestHandler } from "./handleRequest.js";
import { resetGitHubStateForTesting } from "./utils/github.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetGitHubStateForTesting();
});

it("canonicalizes non-local origins and alternate ports to https://plugins.dprint.dev", async () => {
  const canonicalOrigin = "https://plugins.dprint.dev";
  await env.PLUGIN_CACHE.put(
    `info-cache/${encodeURIComponent(canonicalOrigin)}.json`,
    JSON.stringify({ latest: [] }),
    { httpMetadata: { contentType: "application/json; charset=utf-8" } },
  );

  const fetchMock = vi.fn(() => {
    throw new Error("Should not trigger an upstream rebuild for alternate port/host");
  });
  vi.stubGlobal("fetch", fetchMock);

  const { handleRequest } = createRequestHandler();

  // alternate Cloudflare port hits the same canonical R2/edge cache without rebuilding
  const altPortInfo = await handleRequest(new Request("https://plugins.dprint.dev:8443/info.json"));
  expect(altPortInfo.status).toEqual(200);
  expect(await altPortInfo.json()).toEqual({ latest: [] });

  // alternate host redirects use canonical origin
  const redirectRes = await handleRequest(new Request("https://evil.workers.dev/dprint/malva/latest.json"));
  expect(redirectRes.status).toEqual(302);
  expect(redirectRes.headers.get("location")).toEqual("https://plugins.dprint.dev/g-plane/malva/latest.json");

  const nonWasmRedirect = await handleRequest(new Request("https://plugins.dprint.dev:8443/prettier-0.7.0.json"));
  expect(nonWasmRedirect.status).toEqual(302);
  expect(nonWasmRedirect.headers.get("location")).toEqual(
    "https://plugins.dprint.dev/dprint/dprint-plugin-prettier/0.7.0/asset/plugin.json",
  );

  // localhost and 127.0.0.1 origins are preserved for local development
  const localRedirect = await handleRequest(new Request("http://localhost:8787/dprint/malva/latest.json"));
  expect(localRedirect.status).toEqual(302);
  expect(localRedirect.headers.get("location")).toEqual("http://localhost:8787/g-plane/malva/latest.json");

  const loopbackRedirect = await handleRequest(new Request("http://127.0.0.1:8787/dprint/malva/latest.json"));
  expect(loopbackRedirect.status).toEqual(302);
  expect(loopbackRedirect.headers.get("location")).toEqual("http://127.0.0.1:8787/g-plane/malva/latest.json");

  expect(fetchMock).not.toHaveBeenCalled();

  // non-redirect latest.json embeds canonical origin in returned url field
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(
        JSON.stringify([{ tag_name: "0.95.0", draft: false, prerelease: false, assets: [] }]),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    ),
  );
  const latestJsonRes = await handleRequest(
    new Request("https://plugins.dprint.dev:8443/dprint/typescript/latest.json"),
  );
  expect(latestJsonRes.status).toEqual(200);
  expect(await latestJsonRes.json()).toMatchObject({
    url: "https://plugins.dprint.dev/typescript-0.95.0.wasm",
  });
});

it("resolves old_redirects.json mappings regardless of alternate port or host", async () => {
  const validWasm = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const requested: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requested.push(url);
      return new Response(validWasm, { status: 200, headers: { "content-type": "application/wasm" } });
    }),
  );

  const { handleRequest } = createRequestHandler();
  const res = await handleRequest(new Request("https://plugins.dprint.dev:8443/typescript-0.62.1.wasm"));
  expect(res.status).toEqual(200);
  await res.arrayBuffer();
  expect(requested).toEqual([
    "https://github.com/dprint/dprint-plugin-typescript/releases/download/0.62.1/typescript.wasm",
  ]);
});

it("requires exact matches for /info.json and /cli.json", async () => {
  const { handleRequest } = createRequestHandler();
  for (const path of ["/info.json/extra", "/info.json123", "/cli.json/extra", "/cli.json123"]) {
    const res = await handleRequest(new Request(`https://plugins.dprint.dev${path}`));
    expect(res.status, path).toEqual(404);
  }
});
