import { afterEach, expect, it, vi } from "vitest";
import { getLatestInfo } from "./plugins.js";
import { type PluginReleaseInfo, readInfoFile, type ResolvedSources, toPluginData } from "./readInfoFile.js";
import { resetSchemaCacheForTesting } from "./schemaPluginInfo.js";
import { resetGitHubStateForTesting } from "./utils/github.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetGitHubStateForTesting();
  resetSchemaCacheForTesting();
});

const info: PluginReleaseInfo = {
  version: "1.0.0",
  url: "https://plugins.dprint.dev/test-1.0.0.wasm",
  repoUrl: "https://github.com/dprint/dprint-plugin-test",
  downloadKey: "dprint/dprint-plugin-test",
  tag: "1.0.0",
  schemaGithubUrl: "https://github.com/dprint/dprint-plugin-test/releases/download/1.0.0/schema.json",
};

function createSources(data: Partial<ResolvedSources> = {}): ResolvedSources {
  return {
    downloadCounts: new Map([[info.downloadKey, { allVersions: 100, byTag: new Map([["1.0.0", 40]]) }]]),
    npmDownloadCounts: new Map([["@dprint/test", 900]]),
    npmVersions: new Map([["@dprint/test", "1.2.3"]]),
    ...data,
  };
}

it("should add npm downloads to the total", () => {
  const result = toPluginData({ name: "t", npm: { name: "@dprint/test" } }, info, createSources());
  expect(result.downloadCount.allVersions).toEqual(1000);
  // the current version stays registry only — npm has no per version breakdown
  expect(result.downloadCount.currentVersion).toEqual(40);
});

it("should leave a plugin that isn't on npm counting only the registry", () => {
  const result = toPluginData({ name: "t" }, info, createSources());
  expect(result.downloadCount.allVersions).toEqual(100);
  expect(result.npm).toEqual(undefined);
});

it("should keep the npm properties info.json declared", () => {
  const result = toPluginData(
    { name: "t", npm: { name: "@dprint/test", path: "test/plugin.wasm" } },
    info,
    createSources(),
  );
  expect(result.npm).toEqual({ name: "@dprint/test", version: "1.2.3", path: "test/plugin.wasm" });
});

it("should keep the package when its version couldn't be resolved", () => {
  const result = toPluginData(
    { name: "t", npm: { name: "@dprint/test" } },
    info,
    createSources({ npmVersions: new Map() }),
  );
  // the cli reads the name to know the plugin is on npm, so it has to survive
  expect(result.npm).toEqual({ name: "@dprint/test" });
  // and an absent version is omitted rather than serialized as null
  expect(JSON.stringify(result.npm)).toEqual(`{"name":"@dprint/test"}`);
});

it("should tolerate every lookup coming back empty", () => {
  const result = toPluginData({ name: "t", npm: { name: "@dprint/test" } }, info, {
    downloadCounts: new Map(),
    npmDownloadCounts: new Map(),
    npmVersions: new Map(),
  });
  expect(result.downloadCount).toEqual({ currentVersion: 0, allVersions: 0 });
  expect(result.url).toEqual(info.url);
});

it("should use what the plugin's schema says about it over info.json", () => {
  const result = toPluginData(
    { name: "t", description: "Old.", configKey: "old", fileExtensions: ["a"], keywords: ["k"] } as { name: string },
    info,
    createSources(),
    { description: "New.", configKey: "test", fileExtensions: ["b", "c"] },
  );
  expect(result).toMatchObject({
    name: "t",
    description: "New.",
    configKey: "test",
    fileExtensions: ["b", "c"],
    // what the schema doesn't say stays as info.json declares it
    keywords: ["k"],
    url: info.url,
  });
});

it("should prefer info.json's displayName over the schema's", () => {
  const result = toPluginData(
    { name: "dprint-plugin-blood", displayName: "blood" },
    info,
    createSources(),
    { displayName: "dprint-plugin-blood", description: "New." },
  );
  expect(result.displayName).toEqual("blood");
  expect(result.description).toEqual("New.");

  // community plugins keep their org-qualified displayName
  const community = toPluginData(
    { name: "dprint_plugin_malva", displayName: "g-plane/malva" },
    info,
    createSources(),
    { displayName: "malva" },
  );
  expect(community.displayName).toEqual("g-plane/malva");

  // falls back to the schema's displayName when info.json omits it
  const fallback = toPluginData(
    { name: "dprint-plugin-test" },
    info,
    createSources(),
    { displayName: "test" },
  );
  expect(fallback.displayName).toEqual("test");
});

const previous = {
  name: "t",
  url: "https://plugins.dprint.dev/test-0.9.0.wasm",
  version: "1.0.0",
  npm: { name: "@dprint/test", version: "1.2.2" },
  downloadCount: { currentVersion: 30, allVersions: 950 },
};

it("should use the previous build's npm data when looking it up failed", () => {
  const result = toPluginData(
    { name: "t", npm: { name: "@dprint/test" } },
    info,
    createSources({ npmVersions: new Map(), npmDownloadCounts: new Map() }),
    undefined,
    previous,
  );
  expect(result.npm).toEqual({ name: "@dprint/test", version: "1.2.2" });
  // the previous total rather than one without the npm downloads
  expect(result.downloadCount).toEqual({ currentVersion: 40, allVersions: 950 });
});

it("should use the previous build's download counts when analytics failed", () => {
  const sources = createSources({ downloadCounts: undefined });
  expect(toPluginData({ name: "t", npm: { name: "@dprint/test" } }, info, sources, undefined, previous).downloadCount)
    .toEqual({ currentVersion: 30, allVersions: 950 });
  // the previous count of the current version is only used for the same version
  expect(
    toPluginData({ name: "t" }, info, sources, undefined, { ...previous, version: "0.9.0" }).downloadCount,
  ).toEqual({ currentVersion: 0, allVersions: 950 });
  // without a previous build, nothing is made up
  expect(toPluginData({ name: "t" }, info, sources).downloadCount).toEqual({ currentVersion: 0, allVersions: 0 });
});

it("should not use the previous build when the lookups succeeded", () => {
  const result = toPluginData({ name: "t", npm: { name: "@dprint/test" } }, info, createSources(), undefined, previous);
  expect(result.npm).toEqual({ name: "@dprint/test", version: "1.2.3" });
  expect(result.downloadCount).toEqual({ currentVersion: 40, allVersions: 1000 });
});

it("should omit schemaGithubUrl when a release has no schema asset and resolve custom asset names when present", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://api.github.com/repos/bartlomieju/lax-markup/releases") {
        return new Response(
          JSON.stringify([{
            tag_name: "0.3.2",
            draft: false,
            prerelease: false,
            assets: [{ name: "plugin.wasm", digest: null }],
          }]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://api.github.com/repos/sargunv/jolt/releases") {
        return new Response(
          JSON.stringify([{
            tag_name: "0.20261215.0",
            draft: false,
            prerelease: false,
            assets: [null, { name: "plugin.wasm", digest: null }, { name: "dprint-schema.json", digest: null }],
          }]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    }),
  );

  const laxInfo = await getLatestInfo("bartlomieju", "lax-markup", "https://plugins.dprint.dev");
  expect(laxInfo?.schemaGithubUrl).toBeUndefined();

  const joltInfo = await getLatestInfo("sargunv", "jolt", "https://plugins.dprint.dev");
  expect(joltInfo?.schemaGithubUrl).toEqual(
    "https://github.com/sargunv/jolt/releases/download/0.20261215.0/dprint-schema.json",
  );
});

it("should skip schema fetches for releases without schema assets and bound schema concurrency", async () => {
  const fetchedSchemaUrls: string[] = [];
  let inFlightSchemas = 0;
  let maxConcurrentSchemas = 0;
  let schemaCallIndex = 0;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("https://api.github.com/repos/")) {
        const hasSchema = !url.includes("/bartlomieju/lax-");
        return new Response(
          JSON.stringify([{
            tag_name: "1.0.0",
            draft: false,
            prerelease: false,
            assets: hasSchema
              ? [{ name: "plugin.wasm", digest: null }, { name: "schema.json", digest: null }]
              : [{ name: "plugin.wasm", digest: null }],
          }]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.startsWith("https://github.com/") && url.endsWith(".json")) {
        const callId = schemaCallIndex++;
        const repoKey = url.slice("https://github.com/".length).split("/releases/")[0]!;
        fetchedSchemaUrls.push(url);
        inFlightSchemas++;
        maxConcurrentSchemas = Math.max(maxConcurrentSchemas, inFlightSchemas);
        // vary completion delays to verify result index alignment across out-of-order completions
        await new Promise((resolve) => setTimeout(resolve, (callId % 3) + 1));
        inFlightSchemas--;
        return new Response(JSON.stringify({ "x-plugin": { description: `Schema for ${repoKey}` } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(null, { status: 404 });
    }),
  );

  const built = await readInfoFile("https://schema-skip-test.dprint.dev");

  expect(fetchedSchemaUrls.some((url) => url.includes("/bartlomieju/lax-"))).toBe(false);
  expect(fetchedSchemaUrls.length).toBeGreaterThan(10);
  expect(maxConcurrentSchemas).toBeGreaterThan(1);
  expect(maxConcurrentSchemas).toBeLessThanOrEqual(6);

  const tsEntry = built.latest.find((p) => p.name === "dprint-plugin-typescript");
  expect(tsEntry?.description).toEqual("Schema for dprint/dprint-plugin-typescript");
  const laxEntry = built.latest.find((p) => p.name === "lax-markup");
  expect(laxEntry?.description).not.toContain("Schema for");
});
