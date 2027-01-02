// reads what a plugin says about itself in the `x-plugin` of its release's
// schema.json, which info.json lists instead of what's declared in this repo's
// info.json (see `@dprint/automation`'s `SchemaPluginInfo`)

import type { PluginConfigItem } from "./readInfoFile.js";
import { fetchWithRetries } from "./utils/fetchWithRetries.js";
import { LruCache } from "./utils/LruCache.js";
import { r2Get, r2Put } from "./utils/r2Cache.js";
import { withTimeout } from "./utils/withTimeout.js";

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

const MAX_SCHEMA_BYTES = 512 * 1024; // 512KB
const SCHEMA_FETCH_TIMEOUT_MS = 10_000;
const MAX_DISPLAY_NAME_LEN = 100;
const MAX_DESCRIPTION_LEN = 500;
const MAX_CONFIG_KEY_LEN = 100;
const MAX_ARRAY_ITEMS = 100;
const MAX_ARRAY_ITEM_LEN = 100;
const MAX_DEFAULT_CONFIG_BYTES = 16 * 1024;
const MAX_CONFIG_ITEMS = 50;
const MAX_CONFIG_ITEMS_BYTES = 32 * 1024;
const MAX_COMMAND_LEN = 200;
const MAX_JSON_DEPTH = 16;

const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const textEncoder = new TextEncoder();

const stringPropertyLimits = {
  description: MAX_DESCRIPTION_LEN,
  configKey: MAX_CONFIG_KEY_LEN,
} as const;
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
    console.error(
      `Failed reading the plugin info in ${schemaGithubUrl}: ${err instanceof Error ? err.message : err}`,
      err,
    );
    return undefined;
  }
}

/**
 * Reads the `x-plugin` of a schema, leaving out the properties that don't
 * have the right type or exceed size bounds, or returns undefined when it doesn't have one.
 */
export function readSchemaPluginInfo(schema: unknown): SchemaPluginInfo | undefined {
  const info = getObjectProperty(schema, "x-plugin");
  if (!isObject(info)) {
    return undefined;
  }
  const result: SchemaPluginInfo = {};
  const displayName = getObjectProperty(info, "displayName");
  if (typeof displayName === "string" && displayName.length <= MAX_DISPLAY_NAME_LEN) {
    const normalized = normalizeDisplayName(displayName);
    if (normalized != null) {
      result.displayName = normalized;
    }
  }
  for (const [name, maxLen] of Object.entries(stringPropertyLimits) as [keyof typeof stringPropertyLimits, number][]) {
    const value = getObjectProperty(info, name);
    if (typeof value === "string" && value.length <= maxLen) {
      if (name === "configKey" && FORBIDDEN_OBJECT_KEYS.has(value)) {
        continue;
      }
      result[name] = value;
    }
  }
  for (const name of arrayProperties) {
    const value = getObjectProperty(info, name);
    if (isBoundedStringArray(value, MAX_ARRAY_ITEMS, MAX_ARRAY_ITEM_LEN)) {
      result[name] = value;
    }
  }
  const defaultConfig = getObjectProperty(info, "defaultConfig");
  if (
    isObject(defaultConfig)
    && hasSafeObjectStructure(defaultConfig, MAX_JSON_DEPTH)
    && isSafeJsonSize(defaultConfig, MAX_DEFAULT_CONFIG_BYTES)
  ) {
    result.defaultConfig = defaultConfig;
  }
  const configItems = getObjectProperty(info, "configItems");
  if (
    Array.isArray(configItems)
    && configItems.length <= MAX_CONFIG_ITEMS
    && configItems.every(isConfigItem)
    && hasSafeObjectStructure(configItems, MAX_JSON_DEPTH)
    && isSafeJsonSize(configItems, MAX_CONFIG_ITEMS_BYTES)
  ) {
    result.configItems = configItems;
  }
  return result;
}

/** Clears the in-memory schema cache. Intended for tests. */
export function resetSchemaCacheForTesting() {
  cache.clear();
}

// gets the schema from the same cache in R2 that serving it uses, or GitHub,
// or returns undefined when the release doesn't have one
async function fetchSchemaText(githubUrl: string, ctx?: ExecutionContext) {
  const r2Object = await r2Get(githubUrl);
  if (r2Object != null) {
    if (r2Object.size > MAX_SCHEMA_BYTES) {
      await r2Object.body.cancel().catch(() => {});
      throw new Error(`Cached schema ${githubUrl} exceeds ${MAX_SCHEMA_BYTES} bytes.`);
    }
    return await r2Object.text();
  }
  const fetched = await withTimeout(async (signal) => {
    const response = await fetchWithRetries(githubUrl, {
      headers: { "user-agent": "dprint-plugins" },
      signal,
    }, /* retries */ 1);
    if (response.status === 404) {
      await response.body?.cancel();
      return undefined;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Failed fetching ${githubUrl}: ${response.status}`);
    }
    if (!response.headers.has("content-encoding")) {
      const contentLength = Number(response.headers.get("content-length"));
      if (Number.isFinite(contentLength) && contentLength > MAX_SCHEMA_BYTES) {
        await response.body?.cancel();
        throw new Error(`Schema ${githubUrl} exceeds ${MAX_SCHEMA_BYTES} bytes.`);
      }
    }
    const body = await readBytesWithLimit(response, MAX_SCHEMA_BYTES, signal);
    if (body == null) {
      throw new Error(`Schema ${githubUrl} exceeds ${MAX_SCHEMA_BYTES} bytes.`);
    }
    return {
      body,
      contentType: "application/json; charset=utf-8",
    };
  }, SCHEMA_FETCH_TIMEOUT_MS);
  if (fetched == null) {
    return undefined;
  }
  const r2Promise = r2Put(githubUrl, fetched.body, fetched.contentType);
  if (ctx != null) {
    ctx.waitUntil(r2Promise);
  } else {
    await r2Promise;
  }
  return new TextDecoder().decode(fetched.body);
}

async function readBytesWithLimit(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<ArrayBuffer | undefined> {
  if (signal.aborted) {
    await response.body?.cancel().catch(() => {});
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  if (response.body == null) {
    return new ArrayBuffer(0);
  }
  const reader = response.body.getReader();
  const onAbort = () => {
    reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (signal.aborted) {
        throw signal.reason ?? new DOMException("Aborted", "AbortError");
      }
      if (done) {
        break;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  const result = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result.buffer;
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
  const config = getObjectProperty(value, "config");
  if (!isObject(config) || !isBoundedStringArray(extensions, MAX_ARRAY_ITEMS, MAX_ARRAY_ITEM_LEN)) {
    return false;
  }
  if (Object.hasOwn(config, "commands")) {
    const commands = config["commands"];
    if (!Array.isArray(commands) || commands.length > MAX_ARRAY_ITEMS || !commands.every(isConfigCommand)) {
      return false;
    }
  }
  return true;
}

function isConfigCommand(value: unknown): boolean {
  if (!isObject(value)) {
    return false;
  }
  if (Object.hasOwn(value, "command")) {
    const cmd = value["command"];
    if (typeof cmd !== "string" || cmd.length > MAX_COMMAND_LEN) {
      return false;
    }
  }
  if (Object.hasOwn(value, "exts")) {
    if (!isBoundedStringArray(value["exts"], MAX_ARRAY_ITEMS, MAX_ARRAY_ITEM_LEN)) {
      return false;
    }
  }
  return true;
}

function isBoundedStringArray(value: unknown, maxItems: number, maxItemLen: number): value is string[] {
  return Array.isArray(value)
    && value.length <= maxItems
    && value.every((item) => typeof item === "string" && item.length <= maxItemLen);
}

function hasSafeObjectStructure(root: unknown, maxDepth: number): boolean {
  const stack: { value: unknown; depth: number }[] = [{ value: root, depth: 0 }];
  while (stack.length > 0) {
    const { value, depth } = stack.pop()!;
    if (value == null || typeof value !== "object") {
      continue;
    }
    if (depth > maxDepth) {
      return false;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item != null && typeof item === "object") {
          stack.push({ value: item, depth: depth + 1 });
        }
      }
      continue;
    }
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) {
        return false;
      }
      const child = (value as Record<string, unknown>)[key];
      if (child != null && typeof child === "object") {
        stack.push({ value: child, depth: depth + 1 });
      }
    }
  }
  return true;
}

function isSafeJsonSize(value: unknown, maxBytes: number): boolean {
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== "string" || serialized.length > maxBytes) {
      return false;
    }
    return textEncoder.encode(serialized).byteLength <= maxBytes;
  } catch {
    return false;
  }
}

// the schema comes from a plugin, so it's looked up without the prototype
// (ex. `constructor`)
function getObjectProperty(value: unknown, name: string): unknown {
  return isObject(value) && Object.hasOwn(value, name) ? value[name] : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value != null && !Array.isArray(value);
}
