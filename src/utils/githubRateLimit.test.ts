import { afterEach, expect, it, vi } from "vitest";
import { createRequestHandler } from "../handleRequest.js";
import { isTrustedRepo } from "../plugins.js";
import {
  checkGithubRepoExists,
  getLatestReleaseInfo,
  GitHubRateLimitError,
  resetGitHubStateForTesting,
} from "./github.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetGitHubStateForTesting();
});

it("trusts curated repos case-insensitively and rejects unknown dprint repos", () => {
  expect(isTrustedRepo("dprint", "dprint-plugin-typescript")).toBe(true);
  expect(isTrustedRepo("DPrint", "DPrint-Plugin-TypeScript")).toBe(true);
  expect(isTrustedRepo("g-plane", "malva")).toBe(true);
  expect(isTrustedRepo("jolars", "dprint-plugin-arity")).toBe(true);
  expect(isTrustedRepo("dprint", "random-unknown-repo")).toBe(false);
  expect(isTrustedRepo("attacker", "anything")).toBe(false);
});

it("deduplicates concurrent checkGithubRepoExists calls case-insensitively", async () => {
  let release!: () => void;
  const fetchMock = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        release = () => resolve(new Response(null, { status: 200 }));
      }),
  );
  vi.stubGlobal("fetch", fetchMock);

  const p1 = checkGithubRepoExists("dedupe-org", "dprint-plugin-dedupe");
  const p2 = checkGithubRepoExists("Dedupe-Org", "DPrint-Plugin-Dedupe");
  await Promise.resolve();
  release();

  expect(await Promise.all([p1, p2])).toEqual([true, true]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("reserves GitHub quota for trusted repos and re-enables untrusted repos after reset", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2027-01-01T00:00:00Z"));
  const resetSeconds = Math.floor(Date.now() / 1000) + 600;

  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = {
      "content-type": "application/json",
      "x-ratelimit-limit": "5000",
      "x-ratelimit-remaining": "400",
      "x-ratelimit-reset": String(resetSeconds),
    };
    if (url.endsWith("/releases")) {
      return new Response(
        JSON.stringify([{ tag_name: "1.0.0", draft: false, prerelease: false, assets: [] }]),
        { status: 200, headers },
      );
    }
    return new Response(null, { status: 404, headers });
  });
  vi.stubGlobal("fetch", fetchMock);

  // seed rate-limit state via a trusted call
  const trustedFirst = await getLatestReleaseInfo("dprint", "dprint-plugin-typescript", "plugin.wasm", {
    trusted: true,
  });
  expect(trustedFirst?.tagName).toEqual("1.0.0");

  // untrusted calls are rejected without hitting fetch once remaining <= reserve (500)
  await expect(
    getLatestReleaseInfo("random-user", "random-repo-quota-test", "plugin.wasm", { trusted: false }),
  ).rejects.toBeInstanceOf(GitHubRateLimitError);

  const { handleRequest } = createRequestHandler();
  // latest.json, plugin, and schema routes all surface 429
  for (
    const path of [
      "/random-user/random-repo-quota-test-2/latest.json",
      "/random-user/random-repo-quota-test-3-1.0.0.wasm",
      "/random-user/random-repo-quota-test-4/1.0.0/schema.json",
      "/dprint/unknown-repo/latest.json",
    ]
  ) {
    const response = await handleRequest(new Request(`https://plugins.dprint.dev${path}`));
    expect(response.status, path).toEqual(429);
    expect(Number(response.headers.get("retry-after")), path).toBeGreaterThan(0);
  }

  // trusted calls still proceed using the reserved quota
  const trustedSecond = await getLatestReleaseInfo("dprint", "dprint-plugin-json", "plugin.wasm", {
    trusted: true,
  });
  expect(trustedSecond?.tagName).toEqual("1.0.0");
  expect(fetchMock).toHaveBeenCalledTimes(2);

  // once the reset window passes, untrusted calls proceed again
  vi.setSystemTime(new Date("2027-01-01T00:10:01Z"));
  const untrustedAfterReset = await getLatestReleaseInfo("random-user", "random-repo-after-reset", "plugin.wasm", {
    trusted: false,
  });
  expect(untrustedAfterReset?.tagName).toEqual("1.0.0");
  expect(fetchMock).toHaveBeenCalledTimes(3);
});

it("returns 429 when untrusted queue is saturated without blocking trusted requests", async () => {
  const pendingUntrusted: (() => void)[] = [];
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/dprint/dprint-plugin-typescript/")) {
      return Promise.resolve(
        new Response(JSON.stringify([{ tag_name: "2.0.0", draft: false, prerelease: false, assets: [] }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }
    return new Promise<Response>((resolve) => {
      pendingUntrusted.push(() => resolve(new Response(null, { status: 404 })));
    });
  });
  vi.stubGlobal("fetch", fetchMock);

  // saturate the 10-slot untrusted queue
  const queued = Array.from({ length: 10 }, (_, i) => checkGithubRepoExists(`user-${i}`, `repo-${i}`));
  await Promise.resolve();

  // 11th untrusted request fails fast with 429
  const { handleRequest } = createRequestHandler();
  const saturated = await handleRequest(new Request("https://plugins.dprint.dev/overflow/repo/latest.json"));
  expect(saturated.status).toEqual(429);
  expect(saturated.headers.get("retry-after")).toEqual("5");

  // trusted request completes immediately on its own queue while untrusted queue is full
  const trusted = await getLatestReleaseInfo("dprint", "dprint-plugin-typescript", "plugin.wasm", {
    trusted: true,
  });
  expect(trusted?.tagName).toEqual("2.0.0");

  // drain pending untrusted promises cleanly
  while (queued.length > 0) {
    while (pendingUntrusted.length > 0) {
      pendingUntrusted.shift()!();
    }
    await new Promise((r) => setTimeout(r, 0));
    if (pendingUntrusted.length === 0) {
      break;
    }
  }
  expect(await Promise.all(queued)).toEqual(Array(10).fill(false));
});
