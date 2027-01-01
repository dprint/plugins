import infoJson from "../info.json" with { type: "json" };
import { checkGithubRepoExists, getLatestReleaseInfo } from "./utils/mod.js";

const tagPattern = "([A-Za-z0-9\._]+)";
// repos may only contain alphanumeric, underscores, hyphens, and period
const repoNamePattern = "([A-Za-z0-9\-\._]+)";
const dprintWasmPluginPattern = new URLPattern({
  pathname: `/${repoNamePattern}-${tagPattern}.wasm`,
});
const dprintProcessPluginPattern = new URLPattern({
  pathname: `/${repoNamePattern}-${tagPattern}.json`,
});
// usernames may only contain alphanumeric and hypens
const usernamePattern = `([A-Za-z0-9\-]+)`;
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

// known repos where shortname resolves to dprint-plugin-<name>,
// avoiding a GitHub API call to check existence
const KNOWN_DPRINT_PLUGIN_REPOS = new Set([
  // dprint org
  "dprint/dprint-plugin-typescript",
  "dprint/dprint-plugin-json",
  "dprint/dprint-plugin-markdown",
  "dprint/dprint-plugin-toml",
  "dprint/dprint-plugin-dockerfile",
  "dprint/dprint-plugin-biome",
  "dprint/dprint-plugin-oxc",
  "dprint/dprint-plugin-mago",
  "dprint/dprint-plugin-ruff",
  "dprint/dprint-plugin-jupyter",
  "dprint/dprint-plugin-prettier",
  "dprint/dprint-plugin-roslyn",
  "dprint/dprint-plugin-rustfmt",
  "dprint/dprint-plugin-apfmt",
  "dprint/dprint-plugin-yapf",
  "dprint/dprint-plugin-exec",
  "dprint/dprint-plugin-sql",
  "dprint/dprint-plugin-ini",
  "dprint/dprint-plugin-asciidoc",
  "dprint/dprint-plugin-dlang",
  "dprint/dprint-plugin-blood",
  "dprint/dprint-plugin-bun",
  "dprint/dprint-plugin-clang-format",
  "dprint/dprint-plugin-cedar",
  "dprint/dprint-plugin-kdl",
  "dprint/dprint-plugin-nix",
  "dprint/dprint-plugin-alejandra",
  "dprint/dprint-plugin-shuck",
  "dprint/dprint-plugin-shfmt",
  "dprint/dprint-plugin-stylua",
  "dprint/dprint-plugin-zig",
  "dprint/dprint-plugin-terraform",
  "dprint/dprint-plugin-buildifier",
  "dprint/dprint-plugin-wat",
  "dprint/dprint-plugin-tidy",
  "dprint/dprint-plugin-typstyle",
  "dprint/dprint-plugin-fantomas",
  "dprint/dprint-plugin-gleam",
  "dprint/dprint-plugin-rubyfmt",
  "dprint/dprint-plugin-texfmt",
  "dprint/dprint-plugin-google-java-format",
  "dprint/dprint-plugin-ktfmt",
  // moved to the dprint org, kept so urls from existing configs resolve without an api call
  "kachick/dprint-plugin-kdl",
  "kachick/dprint-plugin-nix",
  "kachick/dprint-plugin-nixfmt",
  "kachick/dprint-plugin-sh",
  "kachick/dprint-plugin-typstyle",
  // community
  "jakebailey/dprint-plugin-gofumpt",
  "malobre/dprint-plugin-vue",
  "drluckyspin/dprint-plugin-swift",
  "jolars/dprint-plugin-panache",
]);

// repos where the short name IS the repo name (no dprint-plugin- prefix)
const KNOWN_NON_PREFIXED_REPOS = new Set([
  "g-plane/malva",
  "g-plane/markup_fmt",
  "g-plane/pretty_yaml",
  "g-plane/pretty_graphql",
  "lucacasonato/mf2-tools",
  "bartlomieju/lax-css",
  "bartlomieju/lax-markup",
  "bartlomieju/lax-sql",
  "sargunv/dprint-clang-format",
  "sargunv/dprint-cmakefmt",
  "sargunv/jolt",
  "cmakefmt/cmakefmt",
  "azais-corentin/cmakefmt",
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
  return INFO_JSON_REPOS.has(key)
    || KNOWN_DPRINT_PLUGIN_REPOS.has(key)
    || KNOWN_NON_PREFIXED_REPOS.has(key)
    || APPROVED_ASSET_REPOS.has(key);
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

const APPROVED_ASSET_REPOS = new Set([
  "drluckyspin/dprint-plugin-swift",
]);

export function isAssetAllowedRepo(username: string, repo: string) {
  const lowerUsername = username.toLowerCase();
  if (lowerUsername === "dprint") {
    return true;
  }
  return APPROVED_ASSET_REPOS.has(`${lowerUsername}/${repo.toLowerCase()}`);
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
  repoName = await getFullRepoName(username, repoName.toLowerCase());
  const releaseInfo = await getLatestReleaseInfo(
    username,
    repoName,
    getReleaseAssetName(username, repoName, "plugin.wasm"),
    { trusted: isTrustedRepo(username, repoName) },
  );
  if (releaseInfo == null) {
    return undefined;
  }
  const displayRepoName = repoName.replace(/^dprint-plugin-/, "");
  const extension = releaseInfo.kind === "wasm" ? "wasm" : "json";

  // include the bare minimum in case someone else wants to implement
  // this behaviour on their server
  return {
    schemaVersion: 1,
    url: username === "dprint"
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
    // the schema.json of the latest release, which may say what info.json lists about the plugin
    schemaGithubUrl: `https://github.com/${username}/${repoName}/releases/download/${releaseInfo.tagName}/${
      getReleaseAssetName(username, repoName, "schema.json")
    }`,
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
    const repo = await getFullRepoName(username, result.pathname.groups[1]!.toLowerCase());
    fileName = getReleaseAssetName(username, repo, fileName);
    const tag = result.pathname.groups[2]!;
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
  const fullName = `dprint-plugin-${lowerRepo}`;
  const nonPrefixedKey = `${lowerUser}/${lowerRepo}`;
  if (KNOWN_NON_PREFIXED_REPOS.has(nonPrefixedKey) || INFO_JSON_REPOS.has(nonPrefixedKey)) {
    return lowerRepo;
  }
  const prefixedKey = `${lowerUser}/${fullName}`;
  if (KNOWN_DPRINT_PLUGIN_REPOS.has(prefixedKey) || INFO_JSON_REPOS.has(prefixedKey)) {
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
