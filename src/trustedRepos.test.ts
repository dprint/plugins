import { expect, test, vi } from "vitest";
import infoJson from "../info.json" with { type: "json" };
import {
  getPluginRepo,
  isAssetAllowedRepo,
  isTrustedRepo,
  isUntrustedRepoRequest,
  tryResolveAssetUrl,
  tryResolvePluginUrl,
} from "./plugins.js";

test("every info.json plugin is trusted and resolves without GitHub API calls", async () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
    throw new Error("unexpected GitHub API fetch");
  });

  try {
    for (const plugin of infoJson.latest) {
      const { username, repoName } = getPluginRepo(plugin);
      const lowerUser = username.toLowerCase();
      const lowerRepo = repoName.toLowerCase();
      const shortRepo = lowerRepo.replace(/^dprint-plugin-/, "");

      expect(isTrustedRepo(username, repoName)).toBe(true);
      expect(isUntrustedRepoRequest(new URL(`https://plugins.dprint.dev/${lowerUser}/${shortRepo}/latest.json`)))
        .toBe(false);
      expect(isUntrustedRepoRequest(new URL(`https://plugins.dprint.dev/${lowerUser}/${shortRepo}-1.0.0.wasm`)))
        .toBe(false);

      const resolved = await tryResolvePluginUrl(
        new URL(`https://plugins.dprint.dev/${lowerUser}/${shortRepo}-1.0.0.wasm`),
      );
      expect(resolved?.username).toBe(lowerUser);
      expect(resolved?.repo).toBe(lowerRepo);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
  }
});

test("unlisted curated repos remain trusted and resolve without GitHub API calls", async () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
    throw new Error("unexpected GitHub API fetch");
  });

  const extraRepos: Array<{ user: string; short: string; full: string }> = [
    { user: "dprint", short: "yapf", full: "dprint-plugin-yapf" },
    { user: "kachick", short: "kdl", full: "dprint-plugin-kdl" },
    { user: "kachick", short: "nix", full: "dprint-plugin-nix" },
    { user: "kachick", short: "nixfmt", full: "dprint-plugin-nixfmt" },
    { user: "kachick", short: "sh", full: "dprint-plugin-sh" },
    { user: "kachick", short: "typstyle", full: "dprint-plugin-typstyle" },
    { user: "malobre", short: "vue", full: "dprint-plugin-vue" },
    { user: "lucacasonato", short: "mf2-tools", full: "mf2-tools" },
    { user: "sargunv", short: "dprint-clang-format", full: "dprint-clang-format" },
    { user: "sargunv", short: "dprint-cmakefmt", full: "dprint-cmakefmt" },
  ];

  try {
    for (const { user, short, full } of extraRepos) {
      expect(isTrustedRepo(user, full)).toBe(true);
      expect(isUntrustedRepoRequest(new URL(`https://plugins.dprint.dev/${user}/${short}-1.0.0.wasm`))).toBe(false);
      const resolved = await tryResolvePluginUrl(new URL(`https://plugins.dprint.dev/${user}/${short}-1.0.0.wasm`));
      expect(resolved?.username).toBe(user);
      expect(resolved?.repo).toBe(full);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
  }
});

test("unknown repos remain untrusted", () => {
  expect(isTrustedRepo("dprint", "dprint-plugin-nonexistent")).toBe(false);
  expect(isTrustedRepo("someone", "random-plugin")).toBe(false);
  expect(isUntrustedRepoRequest(new URL("https://plugins.dprint.dev/dprint/nonexistent/latest.json"))).toBe(true);
  expect(isUntrustedRepoRequest(new URL("https://plugins.dprint.dev/someone/random-1.0.0.wasm"))).toBe(true);
});

test("asset caching uses an explicit allowlist and rejects non-plugin dprint org repos", () => {
  expect(isAssetAllowedRepo("dprint", "dprint-plugin-prettier")).toBe(true);
  expect(isAssetAllowedRepo("dprint", "dprint-plugin-csharpier")).toBe(true);
  expect(isAssetAllowedRepo("dprint", "dprint-plugin-yapf")).toBe(true);
  expect(isAssetAllowedRepo("drluckyspin", "dprint-plugin-swift")).toBe(true);

  for (const repo of ["dprint", "dprint-vscode", "plugins", "dprint-plugin-nonexistent"]) {
    expect(isAssetAllowedRepo("dprint", repo), repo).toBe(false);
    const assetUrl = new URL(`https://plugins.dprint.dev/dprint/${repo}/1.0.0/asset/file.zip`);
    expect(tryResolveAssetUrl(assetUrl), repo).toEqual({
      githubUrl: `https://github.com/dprint/${repo}/releases/download/1.0.0/file.zip`,
      shouldCache: false,
    });
    expect(isUntrustedRepoRequest(assetUrl), repo).toBe(true);
  }
});
