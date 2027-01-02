import { env } from "cloudflare:workers";
import infoJson from "../../info.json" with { type: "json" };
import { fetchWithRetries } from "./fetchWithRetries.js";
import { LazyExpirableValue } from "./LazyExpirableValue.js";
import { readTextWithSignal, withTimeout } from "./withTimeout.js";

// download counts come from the Analytics Engine dataset that each plugin
// download writes a data point to (see trackPluginDownload in handleRequest.ts).
// the dataset only retains roughly the last 90 days, so these are downloads over
// the trailing 30 days ("monthly") rather than all-time totals.

export interface PluginDownloadCounts {
  // downloads over the last 30 days across every version
  allVersions: number;
  // downloads over the last 30 days keyed by the tag that appeared in the request
  // url (a version like "0.1.0" or the "latest" alias)
  byTag: Map<string, number>;
}

const DATASET = "dprint-plugin-downloads";
const WINDOW_DAYS = 30;
const ANALYTICS_FETCH_TIMEOUT_MS = 10_000;

let downloadCounts = createDownloadCountsLoader();

/**
 * Gets the download counts per plugin keyed by `username/repo`, or undefined
 * when getting them failed.
 */
export async function getDownloadCounts(): Promise<Map<string, PluginDownloadCounts> | undefined> {
  try {
    return await downloadCounts.getValue();
  } catch (err) {
    // don't let analytics being unavailable break the info file build, which
    // uses the previous build's counts instead
    console.warn("Failed to get download counts from analytics.", err);
    return undefined;
  }
}

/** Builds the Analytics Engine SQL query filtered to curated plugins and ordered by volume. */
export function buildDownloadCountsQuery(pluginKeys: string[]) {
  const safeKeys = [
    ...new Set(
      pluginKeys
        .map((key) => key.toLowerCase())
        .filter((key) => /^[a-z0-9-]+\/[a-z0-9._-]+$/.test(key)),
    ),
  ];
  const filterClause = safeKeys.length > 0
    ? ` AND lower(index1) IN (${safeKeys.map((key) => `'${key}'`).join(", ")})`
    : " AND 1 = 0";
  return `SELECT lower(index1) AS plugin, blob1 AS tag, sum(_sample_interval * double1) AS downloads`
    + ` FROM "${DATASET}"`
    + ` WHERE timestamp > NOW() - INTERVAL '${WINDOW_DAYS}' DAY${filterClause}`
    + ` GROUP BY plugin, tag ORDER BY downloads DESC LIMIT 10000`;
}

/** Resets in-memory analytics cache. Intended for tests. */
export function resetDownloadCountsForTesting() {
  downloadCounts = createDownloadCountsLoader();
}

function createDownloadCountsLoader() {
  return new LazyExpirableValue<Map<string, PluginDownloadCounts>>({
    expiryMs: 5 * 60 * 1_000, // keep for 5 minutes
    createValue: queryDownloadCounts,
  });
}

async function queryDownloadCounts(): Promise<Map<string, PluginDownloadCounts>> {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const token = env.DPRINT_PLUGINS_ANALYTICS_TOKEN;
  const result = new Map<string, PluginDownloadCounts>();
  if (accountId == null || token == null) {
    console.warn("Analytics credentials not configured. Skipping download counts.");
    return result;
  }

  // index1 is `username/repo`, blob1 is the tag, double1 is 1 per download
  const query = buildDownloadCountsQuery(getKnownPluginKeys());
  const text = await withTimeout(async (signal) => {
    const response = await fetchWithRetries(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/analytics_engine/sql`,
      {
        method: "POST",
        headers: {
          "authorization": `Bearer ${token}`,
          "content-type": "text/plain",
        },
        body: query,
        signal,
      },
      /* retries */ 1,
    );
    const bodyText = await readTextWithSignal(response, signal);
    if (!response.ok) {
      throw new Error(`Analytics query failed: ${response.status}\n\n${bodyText}`);
    }
    return bodyText;
  }, ANALYTICS_FETCH_TIMEOUT_MS);

  const body = JSON.parse(text) as {
    data: { plugin: string; tag: string; downloads: number | string }[];
  };
  for (const row of body.data) {
    const downloads = Number(row.downloads) || 0;
    const counts = getOrCreateCounts(result, row.plugin.toLowerCase());
    counts.allVersions += downloads;
    counts.byTag.set(row.tag, (counts.byTag.get(row.tag) ?? 0) + downloads);
  }
  return result;
}

function getKnownPluginKeys() {
  return infoJson.latest.map((plugin) => {
    const [username, repoName] = new URL(plugin.repoUrl).pathname.slice(1).split("/");
    return `${username!}/${repoName!}`.toLowerCase();
  });
}

function getOrCreateCounts(map: Map<string, PluginDownloadCounts>, plugin: string) {
  let counts = map.get(plugin);
  if (counts == null) {
    counts = { allVersions: 0, byTag: new Map() };
    map.set(plugin, counts);
  }
  return counts;
}
