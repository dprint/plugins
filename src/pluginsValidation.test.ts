import { afterEach, expect, it, vi } from "vitest";
import {
  getLatestInfo,
  tryResolveAssetUrl,
  tryResolveLatestJson,
  tryResolvePluginUrl,
  tryResolveSchemaUrl,
} from "./plugins.js";
import {
  checkGithubRepoExists,
  getCliInfo,
  getLatestReleaseInfo,
  isValidAssetName,
  isValidRepoName,
  isValidTagName,
  isValidUsername,
  resetGitHubStateForTesting,
} from "./utils/github.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetGitHubStateForTesting();
});

it("enforces dot-segment rejection and length bounds on GitHub segment validators", () => {
  expect(isValidUsername("dprint")).toBe(true);
  expect(isValidUsername("a".repeat(39))).toBe(true);
  expect(isValidUsername("a".repeat(40))).toBe(false);
  expect(isValidUsername("bad_user")).toBe(false);
  expect(isValidUsername("bad.user")).toBe(false);
  expect(isValidUsername("")).toBe(false);

  expect(isValidRepoName("dprint-plugin-typescript")).toBe(true);
  expect(isValidRepoName("a".repeat(100))).toBe(true);
  expect(isValidRepoName("a".repeat(101))).toBe(false);
  expect(isValidRepoName(".")).toBe(false);
  expect(isValidRepoName("..")).toBe(false);
  expect(isValidRepoName("...")).toBe(false);

  expect(isValidTagName("v1.0.0")).toBe(true);
  expect(isValidTagName("0.20261215.0")).toBe(true);
  expect(isValidTagName("a".repeat(128))).toBe(true);
  expect(isValidTagName("a".repeat(129))).toBe(false);
  expect(isValidTagName("v1.0.0-alpha.1")).toBe(false);
  expect(isValidTagName("other-1.0.0")).toBe(false);
  expect(isValidTagName(".")).toBe(false);
  expect(isValidTagName("..")).toBe(false);
  expect(isValidTagName("v1/../../evil")).toBe(false);
  expect(isValidTagName("v1?foo=bar")).toBe(false);

  expect(isValidAssetName("plugin.wasm")).toBe(true);
  expect(isValidAssetName("a".repeat(255))).toBe(true);
  expect(isValidAssetName("a".repeat(256))).toBe(false);
  expect(isValidAssetName(".")).toBe(false);
  expect(isValidAssetName("..")).toBe(false);
});

it("rejects dot-segment traversal and oversized segments across all route resolvers without upstream calls", async () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
    throw new Error("unexpected fetch");
  });

  // dot-segment tags and repo names that survive URL normalization because they aren't slash-delimited
  expect(await tryResolvePluginUrl(new URL("https://plugins.dprint.dev/typescript-...wasm"))).toBeUndefined();
  expect(await tryResolvePluginUrl(new URL("https://plugins.dprint.dev/typescript-..wasm"))).toBeUndefined();
  expect(await tryResolvePluginUrl(new URL("https://plugins.dprint.dev/..-1.0.0.wasm"))).toBeUndefined();
  expect(await tryResolvePluginUrl(new URL("https://plugins.dprint.dev/user/..-1.0.0.wasm"))).toBeUndefined();
  expect(await tryResolvePluginUrl(new URL("https://plugins.dprint.dev/user/.-1.0.0.wasm"))).toBeUndefined();
  expect(await tryResolvePluginUrl(new URL("https://plugins.dprint.dev/user/repo-...wasm"))).toBeUndefined();
  expect(await tryResolvePluginUrl(new URL("https://plugins.dprint.dev/user/repo-...json"))).toBeUndefined();
  expect(await tryResolveSchemaUrl(new URL("https://plugins.dprint.dev/user/repo/.../schema.json"))).toBeUndefined();
  expect(tryResolveAssetUrl(new URL("https://plugins.dprint.dev/dprint/dprint-plugin-prettier/.../asset/file.zip")))
    .toBeUndefined();
  expect(tryResolveAssetUrl(new URL("https://plugins.dprint.dev/dprint/dprint-plugin-prettier/1.0.0/asset/...")))
    .toBeUndefined();
  expect(await tryResolveLatestJson(new URL("https://plugins.dprint.dev/user/.../latest.json"))).toBeUndefined();
  // URL-encoded traversal segments
  expect(await tryResolvePluginUrl(new URL("https://plugins.dprint.dev/user/%2e%2e-1.0.0.wasm"))).toBeUndefined();
  expect(await tryResolvePluginUrl(new URL("https://plugins.dprint.dev/user/repo%2fother-1.0.0.wasm"))).toBeUndefined();
  expect(
    tryResolveAssetUrl(new URL("https://plugins.dprint.dev/dprint/dprint-plugin-prettier/1.0.0/asset/%2e%2e")),
  ).toBeUndefined();
  expect(await tryResolveSchemaUrl(new URL("https://plugins.dprint.dev/user/repo/%2e%2e/schema.json"))).toBeUndefined();

  // oversized segments
  expect(await tryResolvePluginUrl(new URL(`https://plugins.dprint.dev/${"a".repeat(40)}/repo-1.0.0.wasm`)))
    .toBeUndefined();
  expect(await tryResolvePluginUrl(new URL(`https://plugins.dprint.dev/user/${"a".repeat(101)}-1.0.0.wasm`)))
    .toBeUndefined();
  // dprint-plugin-<shortName> must also stay within 100 chars
  expect(await tryResolvePluginUrl(new URL(`https://plugins.dprint.dev/${"a".repeat(90)}-1.0.0.wasm`)))
    .toBeUndefined();
  expect(await tryResolvePluginUrl(new URL(`https://plugins.dprint.dev/typescript-${"1".repeat(129)}.wasm`)))
    .toBeUndefined();
  expect(
    tryResolveAssetUrl(
      new URL(`https://plugins.dprint.dev/dprint/dprint-plugin-prettier/1.0.0/asset/${"a".repeat(256)}`),
    ),
  ).toBeUndefined();
  expect(await tryResolveLatestJson(new URL(`https://plugins.dprint.dev/${"a".repeat(40)}/repo/latest.json`)))
    .toBeUndefined();
  expect(await checkGithubRepoExists("user", "..")).toBe(false);
  expect(await checkGithubRepoExists("a".repeat(40), "repo")).toBe(false);
  expect(await checkGithubRepoExists("user", "a".repeat(101))).toBe(false);
  expect(await getLatestInfo("user", "..", "https://plugins.dprint.dev")).toBeUndefined();
  expect(await getLatestReleaseInfo("user", "..", "plugin.wasm", { trusted: false })).toBeUndefined();
  expect(await getLatestReleaseInfo("a".repeat(40), "repo", "plugin.wasm", { trusted: false })).toBeUndefined();
  expect(await getLatestReleaseInfo("user", "a".repeat(101), "plugin.wasm", { trusted: false })).toBeUndefined();

  expect(fetchSpy).not.toHaveBeenCalled();
});

it("rejects malicious, hyphenated, non-string, or oversized tag_name and non-array release payloads", async () => {
  const maliciousTags: unknown[] = [
    "..",
    ".",
    "...",
    "../../dprint/dprint-plugin-typescript/releases/download/0.95.0",
    "other-1.0.0",
    "v1.0.0-alpha.1",
    "v1.0.0/extra",
    "v1.0.0?query=1",
    "v1.0.0#frag",
    "v1.0.0%2e%2e",
    "v1.0.0\r\nX-Injected: 1",
    "v1.0.0\0null",
    "a".repeat(129),
    "",
    null,
    123,
  ];

  for (let i = 0; i < maliciousTags.length; i++) {
    const tag = maliciousTags[i];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify([{ tag_name: tag, draft: false, prerelease: false, assets: [] }]),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      ),
    );
    const repo = `dprint-plugin-badtag-${i}`;
    expect(await getLatestReleaseInfo("someone", repo, "plugin.wasm", { trusted: false })).toBeUndefined();
    expect(await tryResolveLatestJson(new URL(`https://plugins.dprint.dev/someone/${repo}/latest.json`))).toEqual(404);
  }

  // non-array JSON payloads from /releases resolve cleanly to undefined
  for (const [i, payload] of [{ message: "unexpected" }, null, "oops"].entries()) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      ),
    );
    expect(await getLatestReleaseInfo("someone", `dprint-plugin-nonarray-${i}`, "plugin.wasm", { trusted: false }))
      .toBeUndefined();
  }

  // repo whose stripped shortname is a dot-segment keeps the full repo name in generated url
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(
        JSON.stringify([{ tag_name: "1.0.0", draft: false, prerelease: false, assets: [] }]),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    ),
  );
  const dotStripped = await getLatestInfo("someone", "dprint-plugin-..", "https://plugins.dprint.dev");
  expect(dotStripped?.url).toEqual("https://plugins.dprint.dev/someone/dprint-plugin-..-1.0.0.wasm");
  expect(await tryResolvePluginUrl(new URL(dotStripped!.url))).toMatchObject({
    username: "someone",
    repo: "dprint-plugin-..",
    tag: "1.0.0",
  });
});

it("rejects invalid CLI tag_name values in getCliInfo", async () => {
  for (const badTag of ["..", "v1/../../evil", "a".repeat(129), "v1\r\n", null, 123]) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ tag_name: badTag }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      ),
    );
    await expect(getCliInfo()).rejects.toThrow("Invalid CLI release tag name.");
  }
});
