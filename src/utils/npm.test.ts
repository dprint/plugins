import { afterEach, expect, it, vi } from "vitest";
import { fakeNpm } from "./fakeNpm.js";
import { getNpmDownloadCounts, getNpmLatestVersions } from "./npm.js";

// the fake's names differ from the real one below, since npm.ts caches what it
// resolves and a fake value must not stand in for the real lookup
const fakePackages = {
  "@fake/scoped": { version: "1.2.3", downloads: 10 },
  "fake-unscoped": { version: "0.1.0", downloads: 0 },
};
const packageNames = [
  "@fake/scoped",
  "fake-unscoped",
  "@fake/does-not-exist",
  "not a package name",
];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("should get download counts", async () => {
  fakeNpm(fakePackages);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const counts = await getNpmDownloadCounts(packageNames);
  expect(counts.get("@fake/scoped")).toEqual(10);
  expect(counts.get("fake-unscoped")).toEqual(0);
  // a package npm can't resolve has no count rather than a count of zero
  expect(counts.has("@fake/does-not-exist")).toEqual(false);
  expect(counts.has("not a package name")).toEqual(false);
});

it("should get latest versions", async () => {
  fakeNpm(fakePackages);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const versions = await getNpmLatestVersions(packageNames);
  expect(versions.get("@fake/scoped")).toEqual("1.2.3");
  expect(versions.get("fake-unscoped")).toEqual("0.1.0");
  expect(versions.has("@fake/does-not-exist")).toEqual(false);
  expect(versions.has("not a package name")).toEqual(false);
});

it("should not let a package name walk out of the registry url", async () => {
  const requestedUrls = fakeNpm();
  vi.spyOn(console, "error").mockImplementation(() => {});
  // the name is what gets interpolated into the request url, so a segment that
  // is only dots has to be rejected before it becomes a path traversal
  const versions = await getNpmLatestVersions(["..", ".", "...", "@scope/..", "../typescript"]);
  expect(versions.size).toEqual(0);
  expect(requestedUrls).toEqual([]);
});

// the one test that talks to the real npm, to catch its responses changing
it("should get a version and download count from npm", async (context) => {
  const name = "@dprint/typescript";
  const [versions, counts] = await Promise.all([getNpmLatestVersions([name]), getNpmDownloadCounts([name])]);
  expect(versions.get(name)).toMatch(/^\d+\.\d+\.\d+/);
  // npm's downloads API rate limits by IP (Cloudflare "error code: 1015") and
  // blocks GitHub's shared runners for hours at a time, so the count can't be
  // checked then
  if (!counts.has(name) && await isDownloadsApiRateLimited(name)) {
    context.skip("npm's downloads API is rate limiting this machine");
  }
  expect(counts.get(name)).toBeGreaterThan(0);
});

async function isDownloadsApiRateLimited(name: string) {
  const response = await fetch(`https://api.npmjs.org/downloads/point/last-month/${name}`);
  await response.body?.cancel();
  return response.status === 429;
}
