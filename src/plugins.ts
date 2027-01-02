import infoJson from "../info.json" with { type: "json" };
import {
  checkGithubRepoExists,
  getLatestReleaseInfo,
  isValidAssetName,
  isValidRepoName,
  isValidTagName,
  isValidUsername,
} from "./utils/mod.js";

const tagPattern = "([A-Za-z0-9\\._]+)";
// repos may only contain alphanumeric, underscores, hyphens, and period
const repoNamePattern = "([A-Za-z0-9\\-\\._]+)";
const dprintWasmPluginPattern = new URLPattern({
  pathname: `/${repoNamePattern}-${tagPattern}.wasm`,
});
const dprintProcessPluginPattern = new URLPattern({
  pathname: `/${repoNamePattern}-${tagPattern}.json`,
});
// usernames may only contain alphanumeric and hypens
const usernamePattern = "([A-Za-z0-9\\-]+)";
const userRepoPattern = `${usernamePattern}/${repoNamePattern}`;
const userWasmPluginPattern = new URLPattern({
  pathname: `/${userRepoPattern}-${tagPattern}.wasm`,
});
const userProcessPluginPattern = new URLPattern({
  pathname: `/${userRepoPattern}-${tagPattern}.json`,
});
const userSchemaPattern = new URLPattern({
  pathname: `/${userRepoPattern}/${tagPattern}/schema.json`,
});

// curated repos outside info.json (deprecated, moved to the dprint org, or
// unlisted community plugins) so existing config URLs stay trusted and resolve
// without a GitHub API existence check
const EXTRA_KNOWN_REPOS = new Set([
  // deprecated dprint org plugin
  "dprint/dprint-plugin-yapf",
  // moved to the dprint org
  "kachick/dprint-plugin-kdl",
  "kachick/dprint-plugin-nix",
  "kachick/dprint-plugin-nixfmt",
  "kachick/dprint-plugin-sh",
  "kachick/dprint-plugin-typstyle",
  // unlisted community plugins
  "malobre/dprint-plugin-vue",
  "lucacasonato/mf2-tools",
  "sargunv/dprint-clang-format",
  "sargunv/dprint-cmakefmt",
]);

// repos that publish their plugin under release asset names other than the
// conventional ones, keyed by `username/repo`
const RELEASE_ASSET_NAMES = new Map<string, Record<string, string>>([
  ["lucacasonato/mf2-tools", {
    "plugin.wasm": "dprint-plugin-mf2.wasm",
    "schema.json": "dprint-plugin-mf2.schema.json",
  }],
  ["cmakefmt/cmakefmt", {
    "plugin.wasm": "dprint-cmakefmt.wasm",
    "schema.json": "dprint-cmakefmt.schema.json",
  }],
  ["azais-corentin/cmakefmt", {
    "plugin.wasm": "cmakefmt-dprint.wasm",
  }],
  ["sargunv/jolt", {
    "schema.json": "dprint-schema.json",
  }],
]);

// plugins replaced by one in the dprint org, keyed by the full `username/repo`
// their latest.json resolves to. the message is served in latest.json, which
// the cli warns with on `dprint add` and `dprint config update`. the old entry
// has to be removed because `dprint add` sees a different plugin and adds the
// new one alongside it rather than replacing it
const DEPRECATED_REPOS = new Map<string, string>([
  ["kachick/dprint-plugin-kdl", replacedMessage("kachick/kdl", "kdl")],
  ["kachick/dprint-plugin-nix", replacedMessage("kachick/nix", "nix")],
  ["kachick/dprint-plugin-nixfmt", replacedMessage("kachick/nixfmt", "nix")],
  ["kachick/dprint-plugin-sh", replacedMessage("kachick/sh", "shuck")],
  ["kachick/dprint-plugin-typstyle", replacedMessage("kachick/typstyle", "typstyle")],
]);

// curated latest.json redirects so selected community plugins can be added
// with a bare `dprint add <name>` (which requests `dprint/<name>/latest.json`)
const LATEST_JSON_REDIRECTS = new Map<string, string>([
  ["dprint/malva", "g-plane/malva"],
  ["dprint/markup_fmt", "g-plane/markup_fmt"],
  ["dprint/pretty_yaml", "g-plane/pretty_yaml"],
  ["dprint/pretty_graphql", "g-plane/pretty_graphql"],
  ["dprint/jolt", "sargunv/jolt"],
]);

/** The npm package a plugin is distributed as. */
export interface PluginNpmInfo {
  name: string;
  // where the plugin sits within the package, for one that doesn't ship it at
  // the root. defaults to plugin.wasm / plugin.json by plugin kind.
  path?: string;
}

// the npm packages declared in info.json, keyed by `username/repo`. both the
// prefixed and unprefixed repo names are registered because either may be the
// resolved repo name (ex. `dprint/dprint-plugin-typescript` and `g-plane/malva`)
const npmPackagesByRepo = buildNpmPackagesByRepo();

const INFO_JSON_REPOS = new Set(
  infoJson.latest.map((plugin) => {
    const { username, repoName } = getPluginRepo(plugin);
    return `${username}/${repoName}`.toLowerCase();
  }),
);

const KNOWN_REPOS = new Set([
  ...INFO_JSON_REPOS,
  ...EXTRA_KNOWN_REPOS,
]);

// explicit allowlist of repos whose release assets may be proxied and cached
// at `/:user/:repo/:tag/asset/:name`: all curated `dprint` org plugin repos
// plus explicitly approved community process plugins
const APPROVED_ASSET_REPOS = new Set([
  ...[...KNOWN_REPOS].filter((repo) => repo.startsWith("dprint/")),
  "drluckyspin/dprint-plugin-swift",
]);

/** Returns true when a URL targets a repository that is not curated in this registry. */
export function isUntrustedRepoRequest(url: URL): boolean {
  const assetMatch = assetPattern.exec(url);
  if (assetMatch != null) {
    const username = assetMatch.pathname.groups[0]!;
    const repo = assetMatch.pathname.groups[1]!;
    return !isAssetAllowedRepo(username, repo) && !isTrustedRepo(username, repo);
  }

  const latestMatch = userLatestPattern.exec(url);
  if (latestMatch != null) {
    const username = latestMatch.pathname.groups[0]!;
    const shortRepo = latestMatch.pathname.groups[1]!;
    if (LATEST_JSON_REDIRECTS.has(`${username}/${shortRepo}`.toLowerCase())) {
      return false;
    }
    return !isTrustedRepo(username, shortRepo) && !isTrustedRepo(username, `dprint-plugin-${shortRepo}`);
  }

  const dprintMatch = dprintWasmPluginPattern.exec(url) ?? dprintProcessPluginPattern.exec(url);
  if (dprintMatch != null) {
    const shortRepo = dprintMatch.pathname.groups[0]!;
    return !isTrustedRepo("dprint", `dprint-plugin-${shortRepo}`);
  }

  const userMatch = userWasmPluginPattern.exec(url)
    ?? userProcessPluginPattern.exec(url)
    ?? userSchemaPattern.exec(url);
  if (userMatch != null) {
    const username = userMatch.pathname.groups[0]!;
    const shortRepo = userMatch.pathname.groups[1]!;
    return !isTrustedRepo(username, shortRepo) && !isTrustedRepo(username, `dprint-plugin-${shortRepo}`);
  }

  return false;
}

/** Returns true for repositories curated in this registry. */
export function isTrustedRepo(username: string, repo: string) {
  const key = `${username}/${repo}`.toLowerCase();
  return KNOWN_REPOS.has(key) || APPROVED_ASSET_REPOS.has(key);
}

/**
 * The GitHub repo an info.json entry is published from. An entry's `name` is
 * the name the plugin reports about itself, which the cli matches against the
 * plugins in a config file, so it only identifies the plugin: `repoUrl` says
 * where it's published from and `displayName` is what's shown for it.
 */
export function getPluginRepo(plugin: { repoUrl: string }) {
  const [username, repoName] = new URL(plugin.repoUrl).pathname.slice(1).split("/");
  return { username: username!, repoName: repoName! };
}

export function isAssetAllowedRepo(username: string, repo: string) {
  return APPROVED_ASSET_REPOS.has(`${username}/${repo}`.toLowerCase());
}

const assetNamePattern = "([A-Za-z0-9\\-\\._]+)";
const assetPattern = new URLPattern({
  pathname: `/${userRepoPattern}/${tagPattern}/asset/${assetNamePattern}`,
});

export function tryResolveAssetUrl(url: URL): { githubUrl: string; shouldCache: boolean } | undefined {
  const result = assetPattern.exec(url);
  if (!result) {
    return undefined;
  }
  const username = result.pathname.groups[0]!.toLowerCase();
  const repo = result.pathname.groups[1]!.toLowerCase();
  const tag = result.pathname.groups[2]!;
  const assetName = result.pathname.groups[3]!;
  if (
    !isValidUsername(username)
    || !isValidRepoName(repo)
    || !isValidTagName(tag)
    || !isValidAssetName(assetName)
  ) {
    return undefined;
  }
  const githubUrl = `https://github.com/${username}/${repo}/releases/download/${tag}/${assetName}`;
  const shouldCache = isAssetAllowedRepo(username, repo);
  return { githubUrl, shouldCache };
}

export interface PluginUrlResult {
  githubUrl: string;
  username: string;
  repo: string;
  tag: string;
}

export async function tryResolvePluginUrl(url: URL): Promise<PluginUrlResult | undefined> {
  return dprintPluginTagPatternMapper(dprintWasmPluginPattern, url, "plugin.wasm")
    ?? dprintPluginTagPatternMapper(dprintProcessPluginPattern, url, "plugin.json")
    ?? (await userRepoTagPatternMapper(userWasmPluginPattern, url, "plugin.wasm"))
    ?? (await userRepoTagPatternMapper(userProcessPluginPattern, url, "plugin.json"));
}

export async function tryResolveSchemaUrl(url: URL) {
  const result = await userRepoTagPatternMapper(userSchemaPattern, url, "schema.json");
  return result?.githubUrl;
}

export type LatestJsonResult =
  | 404
  | { redirect: string }
  | {
    schemaVersion: 1;
    url: string;
    version: string;
    checksum: string | undefined;
    npm: PluginNpmInfo | undefined;
    deprecated: string | undefined;
  };

const userLatestPattern = new URLPattern({
  pathname: `/${userRepoPattern}/latest.json`,
});
export async function tryResolveLatestJson(url: URL, origin = url.origin): Promise<LatestJsonResult | undefined> {
  const result = userLatestPattern.exec(url);
  if (!result) {
    return undefined;
  }
  // `dprint add <plugin-name>` asks for `dprint/<plugin-name>`, which only
  // resolves to the dprint org (or an explicit entry in LATEST_JSON_REDIRECTS).
  // community plugins are otherwise added as `username/repo` even when their
  // info.json name differs, so a community plugin can't claim a bare name
  // (ex. `cmakefmt` is the name of more than one CMake formatter)
  const username = result.pathname.groups[0]!.toLowerCase();
  const shortRepoName = result.pathname.groups[1]!.toLowerCase();
  if (!isValidUsername(username) || !isValidRepoName(shortRepoName)) {
    return undefined;
  }
  const redirectTarget = LATEST_JSON_REDIRECTS.get(`${username}/${shortRepoName}`);
  if (redirectTarget != null) {
    return { redirect: `${origin}/${redirectTarget}/latest.json` };
  }
  const latestInfo = await getLatestInfo(username, shortRepoName, origin);
  if (latestInfo == null) {
    return 404;
  }

  // include the bare minimum in case someone else wants to implement
  // this behaviour on their server
  return {
    schemaVersion: 1,
    url: latestInfo.url,
    version: latestInfo.version,
    checksum: latestInfo.checksum,
    // when set, the cli writes an npm specifier into config files instead of the url
    npm: latestInfo.npm,
    // when set, the cli warns that the plugin is deprecated with this message
    deprecated: latestInfo.deprecated,
  };
}

export async function getLatestInfo(username: string, repoName: string, origin: string) {
  username = username.toLowerCase();
  repoName = repoName.toLowerCase();
  if (!isValidUsername(username) || !isValidRepoName(repoName)) {
    return undefined;
  }
  repoName = await getFullRepoName(username, repoName);
  if (!isValidRepoName(repoName)) {
    return undefined;
  }
  const schemaAssetName = getReleaseAssetName(username, repoName, "schema.json");
  const releaseInfo = await getLatestReleaseInfo(
    username,
    repoName,
    getReleaseAssetName(username, repoName, "plugin.wasm"),
    { trusted: isTrustedRepo(username, repoName), schemaAssetName },
  );
  if (releaseInfo == null) {
    return undefined;
  }
  const stripped = repoName.replace(/^dprint-plugin-/, "");
  const useShortName = isValidRepoName(stripped);
  const displayRepoName = useShortName ? stripped : repoName;
  const extension = releaseInfo.kind === "wasm" ? "wasm" : "json";

  // include the bare minimum in case someone else wants to implement
  // this behaviour on their server
  return {
    schemaVersion: 1,
    url: username === "dprint" && useShortName
      ? `${origin}/${displayRepoName}-${releaseInfo.tagName}.${extension}`
      : `${origin}/${username}/${displayRepoName}-${releaseInfo.tagName}.${extension}`,
    version: releaseInfo.tagName.replace(/^v/, ""),
    checksum: releaseInfo.checksum,
    // the GitHub repo this plugin is published from (full name already resolved above)
    repoUrl: `https://github.com/${username}/${repoName}`,
    // identifies this plugin's download analytics: the `username/repo` key that
    // downloads are recorded under and the tag of the latest release
    downloadKey: `${username}/${repoName}`,
    tag: releaseInfo.tagName,
    // the schema.json of the latest release when published as a release asset
    schemaGithubUrl: releaseInfo.hasSchema
      ? `https://github.com/${username}/${repoName}/releases/download/${releaseInfo.tagName}/${schemaAssetName}`
      : undefined,
    // the npm package this plugin is published to, when it has one
    npm: npmPackagesByRepo.get(`${username}/${repoName}`),
    // why this plugin shouldn't be used anymore, when it's been replaced
    deprecated: DEPRECATED_REPOS.get(`${username}/${repoName}`),
  };
}

function dprintPluginTagPatternMapper(
  pattern: URLPattern,
  url: URL,
  fileName: string,
): PluginUrlResult | undefined {
  const result = pattern.exec(url);
  if (result) {
    const pluginShortName = result.pathname.groups[0]!.toLowerCase();
    const tag = result.pathname.groups[1]!;
    const repo = `dprint-plugin-${pluginShortName}`;
    if (!isValidRepoName(pluginShortName) || !isValidRepoName(repo) || !isValidTagName(tag)) {
      return undefined;
    }
    const githubUrl = tag === "latest"
      ? `https://github.com/dprint/${repo}/releases/latest/download/${fileName}`
      : `https://github.com/dprint/${repo}/releases/download/${tag}/${fileName}`;
    return { githubUrl, username: "dprint", repo, tag };
  }
  return undefined;
}

async function userRepoTagPatternMapper(
  pattern: URLPattern,
  url: URL,
  fileName: string,
): Promise<PluginUrlResult | undefined> {
  const result = pattern.exec(url);
  if (result) {
    const username = result.pathname.groups[0]!.toLowerCase();
    const rawRepo = result.pathname.groups[1]!.toLowerCase();
    const tag = result.pathname.groups[2]!;
    if (!isValidUsername(username) || !isValidRepoName(rawRepo) || !isValidTagName(tag)) {
      return undefined;
    }
    const repo = await getFullRepoName(username, rawRepo);
    if (!isValidRepoName(repo)) {
      return undefined;
    }
    fileName = getReleaseAssetName(username, repo, fileName);
    const githubUrl = tag === "latest"
      ? `https://github.com/${username}/${repo}/releases/latest/download/${fileName}`
      : `https://github.com/${username}/${repo}/releases/download/${tag}/${fileName}`;
    return { githubUrl, username, repo, tag };
  }
  return undefined;
}

function buildNpmPackagesByRepo() {
  const result = new Map<string, PluginNpmInfo>();
  for (const plugin of infoJson.latest as { repoUrl: string; npm?: PluginNpmInfo }[]) {
    if (plugin.npm == null) {
      continue;
    }
    const { username, repoName } = getPluginRepo(plugin);
    const lowerUser = username.toLowerCase();
    const shortName = repoName.toLowerCase().replace(/^dprint-plugin-/, "");
    result.set(`${lowerUser}/${shortName}`, plugin.npm);
    result.set(`${lowerUser}/dprint-plugin-${shortName}`, plugin.npm);
  }
  return result;
}

function getReleaseAssetName(username: string, repoName: string, fileName: string) {
  return RELEASE_ASSET_NAMES.get(`${username}/${repoName}`.toLowerCase())?.[fileName] ?? fileName;
}

async function getFullRepoName(username: string, repoName: string) {
  const lowerUser = username.toLowerCase();
  const lowerRepo = repoName.toLowerCase();
  if (lowerRepo.startsWith("dprint-plugin-")) {
    return lowerRepo;
  }
  const nonPrefixedKey = `${lowerUser}/${lowerRepo}`;
  if (KNOWN_REPOS.has(nonPrefixedKey)) {
    return lowerRepo;
  }
  const fullName = `dprint-plugin-${lowerRepo}`;
  const prefixedKey = `${lowerUser}/${fullName}`;
  if (KNOWN_REPOS.has(prefixedKey)) {
    return fullName;
  }
  if (await checkGithubRepoExists(lowerUser, fullName)) {
    return fullName;
  } else {
    return lowerRepo;
  }
}

// `oldName` is how the old plugin appears in a config file's plugin urls (ex.
// `kachick/kdl` in `https://plugins.dprint.dev/kachick/kdl-0.4.3.wasm`)
function replacedMessage(oldName: string, newName: string) {
  return `Replaced by dprint/dprint-plugin-${newName}. Remove the ${oldName} plugin from your config, then run \`dprint add ${newName}\`.`;
}
