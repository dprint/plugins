import { expect, it } from "vitest";
import { getNpmDownloadCounts, getNpmLatestVersions } from "./npm.js";

const packageNames = [
  "@dprint/typescript", // scoped
  "dprint-plugin-malva", // unscoped
  "@dprint/this-package-does-not-exist",
  "not a package name",
];

it("should get download counts", async (context) => {
  const counts = await getNpmDownloadCounts(packageNames);
  // npm's downloads API rate limits by IP (Cloudflare "error code: 1015") and
  // blocks GitHub's shared runners for hours at a time, so the counts can't be
  // checked then
  if (!counts.has("@dprint/typescript") && await isDownloadsApiRateLimited()) {
    context.skip("npm's downloads API is rate limiting this machine");
  }
  expect(counts.get("@dprint/typescript")).toBeGreaterThan(0);
  expect(counts.get("dprint-plugin-malva")).toBeGreaterThan(0);
  // a package npm can't resolve has no count rather than a count of zero
  expect(counts.has("@dprint/this-package-does-not-exist")).toEqual(false);
  expect(counts.has("not a package name")).toEqual(false);
});

it("should not let a package name walk out of the registry url", async () => {
  // the name is what gets interpolated into the request url, so a segment that
  // is only dots has to be rejected before it becomes a path traversal
  const versions = await getNpmLatestVersions(["..", ".", "...", "@scope/..", "../typescript"]);
  expect(versions.size).toEqual(0);
});

it("should get latest versions", async () => {
  const versions = await getNpmLatestVersions(packageNames);
  expect(versions.get("@dprint/typescript")).toMatch(/^\d+\.\d+\.\d+/);
  expect(versions.get("dprint-plugin-malva")).toMatch(/^\d+\.\d+\.\d+/);
  expect(versions.has("@dprint/this-package-does-not-exist")).toEqual(false);
  expect(versions.has("not a package name")).toEqual(false);
});

async function isDownloadsApiRateLimited() {
  const response = await fetch("https://api.npmjs.org/downloads/point/last-month/@dprint/typescript");
  await response.body?.cancel();
  return response.status === 429;
}
