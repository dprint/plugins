import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { getSchemaPluginInfo, readSchemaPluginInfo, resetSchemaCacheForTesting } from "./schemaPluginInfo.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetSchemaCacheForTesting();
});

it("should read the plugin info of a schema", () => {
  const info = {
    displayName: "typescript",
    description: "TypeScript code formatter.",
    keywords: ["typescript"],
    configKey: "typescript",
    fileExtensions: ["ts"],
    fileNames: [],
    configExcludes: ["**/node_modules"],
    defaultConfig: { associations: ["**/*.mts"] },
    configItems: [{ match: { fileExtensions: ["sh"] }, config: { commands: [{ command: "shfmt", exts: ["sh"] }] } }],
  };
  expect(readSchemaPluginInfo({ "x-plugin": info, properties: {} })).toEqual(info);
});

it("should leave out what isn't plugin info", () => {
  expect(readSchemaPluginInfo({ properties: {} })).toEqual(undefined);
  expect(readSchemaPluginInfo({ "x-plugin": ["a"] })).toEqual(undefined);
  expect(readSchemaPluginInfo(null)).toEqual(undefined);
  expect(readSchemaPluginInfo("text")).toEqual(undefined);
  expect(
    readSchemaPluginInfo({
      "x-plugin": {
        description: 1,
        keywords: ["a", 2],
        configKey: "a",
        fileExtensions: "ts",
        unknown: "a",
        defaultConfig: ["a"],
        configItems: [{ match: { fileExtensions: "sh" }, config: {} }],
      },
    }),
  ).toEqual({ configKey: "a" });
  // not from the prototype
  expect(readSchemaPluginInfo(JSON.parse(`{ "x-plugin": { "constructor": "a" } }`))).toEqual({});
});

it("should strip the dprint-plugin- prefix from displayName", () => {
  expect(readSchemaPluginInfo({ "x-plugin": { displayName: "dprint-plugin-blood" } }))
    .toEqual({ displayName: "blood" });
  expect(readSchemaPluginInfo({ "x-plugin": { displayName: "jakebailey/dprint-plugin-gofumpt" } }))
    .toEqual({ displayName: "jakebailey/gofumpt" });
  expect(readSchemaPluginInfo({ "x-plugin": { displayName: "g-plane/malva" } }))
    .toEqual({ displayName: "g-plane/malva" });
  // empty or prefix-only values are omitted
  expect(readSchemaPluginInfo({ "x-plugin": { displayName: "" } })).toEqual({});
  expect(readSchemaPluginInfo({ "x-plugin": { displayName: "dprint-plugin-" } })).toEqual({});
  expect(readSchemaPluginInfo({ "x-plugin": { displayName: "org/dprint-plugin-" } })).toEqual({});
});

it("should reject malformed configItems, prototype keys, deep nesting, and oversized UTF-8 payloads", () => {
  expect(
    readSchemaPluginInfo({
      "x-plugin": {
        description: "a".repeat(501),
        keywords: Array.from({ length: 101 }, (_, i) => `k${i}`),
        defaultConfig: { blob: "x".repeat(20_000) },
        configItems: [
          { match: { fileExtensions: ["sh"] }, config: { commands: "not-an-array" } },
        ],
      },
    }),
  ).toEqual({});

  expect(
    readSchemaPluginInfo({
      "x-plugin": {
        configItems: [
          { match: { fileExtensions: ["sh"] }, config: { commands: [{ command: "shfmt", exts: 123 }] } },
        ],
      },
    }),
  ).toEqual({});

  // 7,000 3-byte UTF-8 chars is <16,384 UTF-16 code units but >21KB in UTF-8
  expect(
    readSchemaPluginInfo({
      "x-plugin": {
        defaultConfig: { text: "漢".repeat(7_000) },
      },
    }),
  ).toEqual({});

  // prototype-polluting keys in configKey, defaultConfig, and configItems
  expect(
    readSchemaPluginInfo(
      JSON.parse(
        `{
          "x-plugin": {
            "configKey": "__proto__",
            "defaultConfig": { "nested": { "__proto__": { "polluted": true } } },
            "configItems": [{ "match": { "fileExtensions": ["sh"] }, "config": { "constructor": {} } }]
          }
        }`,
      ),
    ),
  ).toEqual({});

  // pathological nesting depth (>16)
  let deeplyNested: Record<string, unknown> = { leaf: true };
  for (let i = 0; i < 20; i++) {
    deeplyNested = { child: deeplyNested };
  }
  expect(readSchemaPluginInfo({ "x-plugin": { defaultConfig: deeplyNested } })).toEqual({});
});

it("should reject oversized schema.json responses from HTTP and R2 without caching", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const validSmallJson = JSON.stringify({ "x-plugin": { description: "ok" } });
  const validHugeJson = JSON.stringify({
    "x-plugin": { description: "ok" },
    padding: "a".repeat(520 * 1024),
  });

  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("with-length")) {
      return new Response(validSmallJson, {
        status: 200,
        headers: {
          "content-type": "application/json",
          "content-length": String(600 * 1024),
        },
      });
    }
    return new Response(validHugeJson, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);

  expect(
    await getSchemaPluginInfo("https://github.com/someone/with-length/releases/download/1.0.0/schema.json"),
  ).toEqual(undefined);
  expect(await env.PLUGIN_CACHE.get("someone/with-length/releases/download/1.0.0/schema.json")).toEqual(null);

  expect(
    await getSchemaPluginInfo("https://github.com/someone/chunked-huge/releases/download/1.0.0/schema.json"),
  ).toEqual(undefined);
  expect(await env.PLUGIN_CACHE.get("someone/chunked-huge/releases/download/1.0.0/schema.json")).toEqual(null);

  // oversized schema already cached in R2 is rejected without calling fetch
  fetchMock.mockClear();
  await env.PLUGIN_CACHE.put("someone/r2-huge/releases/download/1.0.0/schema.json", validHugeJson, {
    httpMetadata: { contentType: "application/json" },
  });
  expect(
    await getSchemaPluginInfo("https://github.com/someone/r2-huge/releases/download/1.0.0/schema.json"),
  ).toEqual(undefined);
  expect(fetchMock).not.toHaveBeenCalled();
});

it("should time out a stalled schema.json response body read", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      const stalledStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`{"x-plugin":{"description":"partial"`));
        },
      });
      return new Response(stalledStream, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );

  const promise = getSchemaPluginInfo("https://github.com/someone/stalled/releases/download/1.0.0/schema.json");
  await vi.advanceTimersByTimeAsync(10_500);
  expect(await promise).toEqual(undefined);
  expect(await env.PLUGIN_CACHE.get("someone/stalled/releases/download/1.0.0/schema.json")).toEqual(null);
});

it("should include error message details when schema fetch fails with a non-404 status", async () => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("rate limited", { status: 429, headers: { "retry-after": "60" } })),
  );

  const result = await getSchemaPluginInfo(
    "https://github.com/someone/ratelimited/releases/download/1.0.0/schema.json",
  );
  expect(result).toBeUndefined();
  expect(errorSpy).toHaveBeenCalledWith(
    expect.stringContaining(
      "Failed fetching https://github.com/someone/ratelimited/releases/download/1.0.0/schema.json: 429",
    ),
    expect.any(Error),
  );
});
