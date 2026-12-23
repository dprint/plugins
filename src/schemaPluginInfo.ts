// reads what a plugin says about itself in the `x-plugin` of its release's
// schema.json, which info.json lists instead of what's declared in this repo's
// info.json (see `@dprint/automation`'s `SchemaPluginInfo`)

import type { PluginConfigItem } from "./readInfoFile.js";
import { fetchWithRetries } from "./utils/fetchWithRetries.js";
import { LruCache } from "./utils/LruCache.js";
import { r2Get, r2Put } from "./utils/r2Cache.js";

/** What a plugin's schema.json says about the plugin. */
export interface SchemaPluginInfo {
  displayName?: string;
  description?: string;
  keywords?: string[];
  configKey?: string;
  fileExtensions?: string[];
  fileNames?: string[];
  configExcludes?: string[];
  defaultConfig?: Record<string, unknown>;
  configItems?: PluginConfigItem[];
}

const stringProperties = ["description", "configKey"] as const;
const arrayProperties = ["keywords", "fileExtensions", "fileNames", "configExcludes"] as const;

// a release's schema doesn't change, so what it says is kept while the isolate
// lives. a release without a schema or `x-plugin` is kept as null
const cache = new LruCache<string, SchemaPluginInfo | null>({ size: 200 });

/**
 * Gets what the schema.json of a plugin release says about the plugin, or
 * undefined when the release doesn't have one or it couldn't be read.
 */
export async function getSchemaPluginInfo(
  schemaGithubUrl: string,
  ctx?: ExecutionContext,
): Promise<SchemaPluginInfo | undefined> {
  const cached = cache.get(schemaGithubUrl);
  if (cached !== undefined) {
    return cached ?? undefined;
  }
  try {
    const text = await fetchSchemaText(schemaGithubUrl, ctx);
    const info = text == null ? undefined : readSchemaPluginInfo(JSON.parse(text));
    cache.set(schemaGithubUrl, info ?? null);
    return info;
  } catch (err) {
    // not cached, since it's probably temporary
    console.error(`Failed reading the plugin info in ${schemaGithubUrl}.`, err);
    return undefined;
  }
}

/**
 * Reads the `x-plugin` of a schema, leaving out the properties that don't
 * have the right type, or returns undefined when it doesn't have one.
 */
export function readSchemaPluginInfo(schema: unknown): SchemaPluginInfo | undefined {
  const info = getObjectProperty(schema, "x-plugin");
  if (typeof info !== "object" || info == null || Array.isArray(info)) {
    return undefined;
  }
  const result: SchemaPluginInfo = {};
  const displayName = getObjectProperty(info, "displayName");
  if (typeof displayName === "string") {
    const normalized = normalizeDisplayName(displayName);
    if (normalized != null) {
      result.displayName = normalized;
    }
  }
  for (const name of stringProperties) {
    const value = getObjectProperty(info, name);
    if (typeof value === "string") {
      result[name] = value;
    }
  }
  for (const name of arrayProperties) {
    const value = getObjectProperty(info, name);
    if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
      result[name] = value;
    }
  }
  const defaultConfig = getObjectProperty(info, "defaultConfig");
  if (isObject(defaultConfig)) {
    result.defaultConfig = defaultConfig;
  }
  const configItems = getObjectProperty(info, "configItems");
  if (Array.isArray(configItems) && configItems.every(isConfigItem)) {
    result.configItems = configItems;
  }
  return result;
}

// gets the schema from the same cache in R2 that serving it uses, or GitHub,
// or returns undefined when the release doesn't have one
async function fetchSchemaText(githubUrl: string, ctx?: ExecutionContext) {
  const r2Object = await r2Get(githubUrl);
  if (r2Object != null) {
    return await r2Object.text();
  }
  const response = await fetchWithRetries(githubUrl);
  if (response.status === 404) {
    await response.body?.cancel();
    return undefined;
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Failed fetching ${githubUrl}: ${response.status}`);
  }
  const body = await response.arrayBuffer();
  const r2Promise = r2Put(githubUrl, body, response.headers.get("content-type") ?? "application/json");
  if (ctx != null) {
    ctx.waitUntil(r2Promise);
  } else {
    await r2Promise;
  }
  return new TextDecoder().decode(body);
}

// a plugin's schema may put its repo name in displayName (ex. `dprint-plugin-foo`),
// whereas the registry displays the short name used with `dprint add`
function normalizeDisplayName(displayName: string) {
  const normalized = displayName.replace(/(^|\/)dprint-plugin-/, "$1");
  return normalized.length > 0 && !normalized.endsWith("/") ? normalized : undefined;
}

// the cli reads an item's extensions and merges its config into the plugin's
function isConfigItem(value: unknown): value is PluginConfigItem {
  const extensions = getObjectProperty(getObjectProperty(value, "match"), "fileExtensions");
  return isObject(getObjectProperty(value, "config"))
    && Array.isArray(extensions)
    && extensions.every((extension) => typeof extension === "string");
}

// the schema comes from a plugin, so it's looked up without the prototype
// (ex. `constructor`)
function getObjectProperty(value: unknown, name: string): unknown {
  return isObject(value) && Object.hasOwn(value, name) ? value[name] : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value != null && !Array.isArray(value);
}
