import { env } from "cloudflare:workers";
import { fetchWithRetries } from "./fetchWithRetries.js";
import { LazyExpirableValue } from "./LazyExpirableValue.js";
import { LruCache, LruCacheWithExpiry } from "./LruCache.js";
import { createSynchronizedActioner, QueueFullError } from "./synchronizedActioner.js";

/** Error thrown when a GitHub API request is rejected to protect shared rate limits or queues. */
export class GitHubRateLimitError extends Error {
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds = 5) {
    super("GitHub API rate limit or queue capacity exceeded.");
    this.name = "GitHubRateLimitError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface GitHubRequestOptions {
  /** Whether this lookup is for a trusted/known repository with reserved queue and quota priority. */
  trusted?: boolean;
  /** Release asset name for the plugin's schema.json (defaults to "schema.json"). */
  schemaAssetName?: string;
}

const TRUSTED_RATE_LIMIT_RESERVE = 500;
const repoExistsCache = new LruCache<string, boolean>({ size: 1000 });
const inFlightRepoExists = new Map<string, Promise<boolean>>();

// separate queues prevent untrusted repo lookups from head-of-line blocking
// internal/known plugin lookups
const trustedActioner = createSynchronizedActioner({ maxQueueSize: 50 });
const untrustedActioner = createSynchronizedActioner({ maxQueueSize: 10 });

// separate caches prevent untrusted repo misses from evicting known plugins
const trustedReleasesCache = new LruCacheWithExpiry<string, GitHubRelease[] | undefined>({
  size: 200,
  expiryMs: 5 * 60 * 1_000,
  errorBackoffMs: 30_000,
});
const untrustedReleasesCache = new LruCacheWithExpiry<string, GitHubRelease[] | undefined>({
  size: 1000,
  expiryMs: 5 * 60 * 1_000,
  errorBackoffMs: 30_000,
});

interface RateLimitState {
  limit: number;
  remaining: number;
  resetAtMs: number;
}

let rateLimitState: RateLimitState | undefined;

const MAX_USERNAME_LENGTH = 39;
const MAX_REPO_LENGTH = 100;
const MAX_TAG_LENGTH = 128;
const MAX_ASSET_LENGTH = 255;

export function isValidUsername(name: string) {
  return name.length > 0 && name.length <= MAX_USERNAME_LENGTH && /^[A-Za-z0-9-]+$/.test(name);
}

export function isValidRepoName(name: string) {
  return name.length > 0
    && name.length <= MAX_REPO_LENGTH
    && !/^\.+$/.test(name)
    && /^[A-Za-z0-9._-]+$/.test(name);
}

export function isValidTagName(tag: string) {
  // matches plugin URL tagPattern (no `-` so repo-tag splitting stays unambiguous)
  return tag.length > 0
    && tag.length <= MAX_TAG_LENGTH
    && !/^\.+$/.test(tag)
    && /^[A-Za-z0-9._]+$/.test(tag);
}

export function isValidAssetName(name: string) {
  return name.length > 0
    && name.length <= MAX_ASSET_LENGTH
    && !/^\.+$/.test(name)
    && /^[A-Za-z0-9._-]+$/.test(name);
}

export async function checkGithubRepoExists(
  username: string,
  repoName: string,
) {
  const lowerUser = username.toLowerCase();
  const lowerRepo = repoName.toLowerCase();
  if (!isValidUsername(lowerUser) || !isValidRepoName(lowerRepo)) {
    return false;
  }

  const url = `https://api.github.com/repos/${lowerUser}/${lowerRepo}`;
  const cached = repoExistsCache.get(url);
  if (cached != null) {
    return cached;
  }

  let pending = inFlightRepoExists.get(url);
  if (pending == null) {
    pending = fetchRepoExists(url).finally(() => {
      inFlightRepoExists.delete(url);
    });
    inFlightRepoExists.set(url, pending);
  }
  return await pending;
}

export interface ReleaseInfo {
  tagName: string;
  checksum: string | undefined;
  kind: "wasm" | "process";
  hasSchema: boolean;
}

// the wasm asset name may be overridden for repos that don't publish it as plugin.wasm
export async function getLatestReleaseInfo(
  username: string,
  repoName: string,
  wasmAssetName = "plugin.wasm",
  options?: GitHubRequestOptions,
) {
  const releases = await getReleasesData(username, repoName, options?.trusted ?? false);
  if (!Array.isArray(releases)) {
    return undefined;
  }
  const latest = releases.find((release) => !release.draft && !release.prerelease);
  return latest ? getReleaseInfo(latest, wasmAssetName, options?.schemaAssetName ?? "schema.json") : undefined;
}

export async function getCliInfo() {
  const data = await latestCliReleaseInfo.getValue();
  return {
    version: data.tag_name as string,
  };
}

/** Resets in-memory GitHub rate limit tracking and caches. Intended for tests. */
export function resetGitHubStateForTesting() {
  rateLimitState = undefined;
  repoExistsCache.clear();
  inFlightRepoExists.clear();
  trustedReleasesCache.clear();
  untrustedReleasesCache.clear();
}

const latestCliReleaseInfo = new LazyExpirableValue<{ tag_name: string }>({
  expiryMs: 10 * 60 * 1_000, // keep for 10 minutes
  createValue: async () => {
    const url = `https://api.github.com/repos/dprint/dprint/releases/latest`;
    const response = await makeGitHubGetRequest(url, "GET", true);
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Invalid response status: ${response.status}\n\n${text}`);
    }
    const data = await response.json() as { tag_name?: unknown };
    if (typeof data?.tag_name !== "string" || !isValidCliTagName(data.tag_name)) {
      throw new Error("Invalid CLI release tag name.");
    }
    return { tag_name: data.tag_name };
  },
});

async function fetchRepoExists(url: string) {
  try {
    const response = await makeGitHubGetRequest(url, "HEAD", false);
    let result: boolean;
    if (response.status === 200) {
      result = true;
    } else if (response.status === 404) {
      result = false;
    } else {
      // don't cache this response
      throw new Error(`Invalid response status: ${response.status}`);
    }
    repoExistsCache.set(url, result);
    return result;
  } catch (err) {
    if (err instanceof GitHubRateLimitError) {
      throw err;
    }
    // a warning, since the repo name is used as is instead
    console.warn("Failed checking if the GitHub repo exists.", err);
    return false;
  }
}

function getReleaseInfo(
  data: GitHubRelease,
  wasmAssetName: string,
  schemaAssetName: string,
): ReleaseInfo | undefined {
  if (typeof data.tag_name !== "string" || !isValidTagName(data.tag_name)) {
    return undefined;
  }
  const kind = getPluginKind();
  return {
    tagName: data.tag_name,
    checksum: getChecksum(),
    kind,
    hasSchema: hasAsset(schemaAssetName),
  };

  function getChecksum() {
    const assetName = kind === "wasm" ? wasmAssetName : "plugin.json";
    const asset = Array.isArray(data.assets)
      ? data.assets.find((a) => a != null && typeof a === "object" && a.name === assetName)
      : undefined;
    if (asset?.digest) {
      const match = /^sha256:([a-f0-9]{64})$/i.exec(asset.digest);
      if (match?.[1]) {
        return match[1];
      }
    }
    return undefined;
  }

  function getPluginKind(): ReleaseInfo["kind"] {
    return hasAsset("plugin.json") ? "process" : "wasm";
  }

  function hasAsset(name: string) {
    if (!Array.isArray(data.assets)) {
      return false;
    }
    for (const asset of data.assets) {
      if (asset != null && typeof asset === "object" && asset.name === name) {
        return true;
      }
    }
    return false;
  }
}

interface ReleaseAsset {
  name: string;
  digest: string | null;
}

interface GitHubRelease {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  assets: ReleaseAsset[];
}

async function getReleasesData(username: string, repoName: string, trusted: boolean) {
  const lowerUser = username.toLowerCase();
  const lowerRepo = repoName.toLowerCase();
  if (!isValidUsername(lowerUser) || !isValidRepoName(lowerRepo)) {
    return;
  }

  const url = `https://api.github.com/repos/${lowerUser}/${lowerRepo}/releases`;
  const cache = trusted ? trustedReleasesCache : untrustedReleasesCache;
  return await cache.getOrSet(url, async () => {
    const response = await makeGitHubGetRequest(url, "GET", trusted);
    if (response.status === 404) {
      await response.text();
      return;
    } else if (!response.ok) {
      const text = await response.text();
      throw new Error(`Invalid response status: ${response.status}\n\n${text}`);
    }
    return response.json();
  });
}

function isValidCliTagName(tag: string) {
  return tag.length > 0
    && tag.length <= MAX_TAG_LENGTH
    && !/^\.+$/.test(tag)
    && /^[A-Za-z0-9._-]+$/.test(tag);
}

// serializes requests within each queue to respect GitHub API concurrency guidelines
async function makeGitHubGetRequest(url: string, method: "GET" | "HEAD", trusted: boolean) {
  assertRateLimitAvailable(trusted);
  console.log(`Making request to ${url}`);
  const actioner = trusted ? trustedActioner : untrustedActioner;
  try {
    return await actioner.doActionWithTimeout(async (signal) => {
      assertRateLimitAvailable(trusted);
      const response = await fetchWithRetries(url, {
        method,
        headers: getGitHubHeaders(),
        signal,
      }, /* retries */ 1);
      recordRateLimitHeaders(response.headers);
      return response;
    }, 10_000);
  } catch (err) {
    if (err instanceof QueueFullError) {
      throw new GitHubRateLimitError(5);
    }
    throw err;
  }
}

function assertRateLimitAvailable(trusted: boolean) {
  if (trusted || rateLimitState == null) {
    return;
  }
  const now = Date.now();
  if (now >= rateLimitState.resetAtMs) {
    rateLimitState = undefined;
    return;
  }
  const reserve = Math.min(TRUSTED_RATE_LIMIT_RESERVE, Math.floor(rateLimitState.limit * 0.2));
  if (rateLimitState.remaining <= reserve) {
    const retryAfterSeconds = Math.max(1, Math.ceil((rateLimitState.resetAtMs - now) / 1000));
    throw new GitHubRateLimitError(retryAfterSeconds);
  }
}

function recordRateLimitHeaders(headers: Headers) {
  const limitRaw = headers.get("x-ratelimit-limit")?.trim();
  const remainingRaw = headers.get("x-ratelimit-remaining")?.trim();
  const resetRaw = headers.get("x-ratelimit-reset")?.trim();
  if (!limitRaw || !remainingRaw || !resetRaw) {
    return;
  }
  const limit = Number(limitRaw);
  const remaining = Number(remainingRaw);
  const resetSeconds = Number(resetRaw);
  if (
    !Number.isFinite(limit) || limit <= 0
    || !Number.isFinite(remaining) || remaining < 0
    || !Number.isFinite(resetSeconds) || resetSeconds <= 0
  ) {
    return;
  }
  const resetAtMs = resetSeconds * 1000;
  // trusted and untrusted queues can finish out of order, so keep the newest
  // window and the lowest remaining count seen within that window
  if (rateLimitState != null) {
    if (resetAtMs < rateLimitState.resetAtMs) {
      return;
    }
    if (resetAtMs === rateLimitState.resetAtMs) {
      rateLimitState = {
        limit,
        remaining: Math.min(rateLimitState.remaining, remaining),
        resetAtMs,
      };
      return;
    }
  }
  rateLimitState = {
    limit,
    remaining,
    resetAtMs,
  };
}

// headers for GitHub API requests (not raw asset downloads,
// which don't need auth for public repos)
function getGitHubDownloadHeaders() {
  const headers: Record<string, string> = {
    "user-agent": "dprint-plugins",
  };
  const token = env.DPRINT_PLUGINS_GH_TOKEN;
  if (token != null) {
    headers["authorization"] = "token " + token;
  }
  return headers;
}

function getGitHubHeaders() {
  return {
    ...getGitHubDownloadHeaders(),
    "accept": "application/vnd.github.v3+json",
  };
}
