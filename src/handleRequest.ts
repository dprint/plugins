import { env } from "cloudflare:workers";
import { renderHome } from "./home.jsx";
import oldMappings from "./old_redirects.json" with { type: "json" };
import {
  isAssetAllowedRepo,
  isTrustedRepo,
  type PluginUrlResult,
  tryResolveAssetUrl,
  tryResolveLatestJson,
  tryResolvePluginUrl,
  tryResolveSchemaUrl,
} from "./plugins.js";
import { readInfoFile } from "./readInfoFile.js";
import robotsTxt from "./robots.txt";
import styleCSS from "./style.css";
import { fetchWithRetries } from "./utils/fetchWithRetries.js";
import { LruCache } from "./utils/LruCache.js";
import { getCliInfo, GitHubRateLimitError } from "./utils/mod.js";
import { isLatestUrl, r2Get, r2Put } from "./utils/r2Cache.js";

const MAX_MEM_CACHE_BODY_SIZE = 10 * 1024 * 1024; // 10MB per entry
const MAX_MEM_CACHE_TOTAL_BYTES = 24 * 1024 * 1024; // 24MB total in isolate RAM
const MAX_UNTRUSTED_BODY_SIZE = 15 * 1024 * 1024; // 15MB for uncurated third-party repos
const MAX_TRUSTED_BODY_SIZE = 100 * 1024 * 1024; // 100MB for curated/trusted repos
const MAX_BUFFERED_BODY_SIZE = 16 * 1024 * 1024; // 16MB ceiling for buffered reads in Worker RAM

interface ServeOptions {
  trusted: boolean;
  shouldCacheR2: boolean;
}

interface FetchBodyResult {
  body: ArrayBuffer | ReadableStream | string | null;
  status: number;
  contentType: string;
}

const contentTypes = {
  css: "text/css; charset=utf-8",
  html: "text/html; charset=utf-8",
  json: "application/json; charset=utf-8",
  plain: "text/plain; charset=utf-8",
  wasm: "application/wasm",
  octetStream: "application/octet-stream",
};

export function createRequestHandler() {
  const memoryCache = new LruCache<string, { body: ArrayBuffer; contentType: string }>({
    size: 50,
    maxBytes: MAX_MEM_CACHE_TOTAL_BYTES,
    sizeOf: (entry) => entry.body.byteLength,
  });
  const inFlightFetches = new Map<string, Promise<FetchBodyResult>>();
  return {
    async handleRequest(request: Request, ctx?: ExecutionContext) {
      try {
        return await handleInner(request, ctx);
      } catch (err) {
        if (err instanceof GitHubRateLimitError) {
          return new Response("Too Many Requests", {
            status: 429,
            headers: {
              "content-type": contentTypes.plain,
              "retry-after": String(err.retryAfterSeconds),
            },
          });
        }
        throw err;
      }
    },
  };

  async function handleInner(request: Request, ctx?: ExecutionContext) {
    const url = new URL(request.url);
    const assetResult = tryResolveAssetUrl(url);
    if (assetResult != null) {
      if (!assetResult.shouldCache) {
        return createRedirectResponse(request, assetResult.githubUrl);
      }
      return servePlugin(request, assetResult.githubUrl, { trusted: true, shouldCacheR2: true }, ctx);
    }

    const githubUrl = await resolvePluginOrSchemaUrl(url);
    if (githubUrl != null) {
      const parsedRelease = parseGithubReleaseUrl(githubUrl);
      if (!githubUrl.endsWith(".wasm")) {
        // redirect non-wasm files to asset URL so relative URLs in
        // plugin.json files resolve correctly
        const assetPath = githubUrlToAssetPath(githubUrl);
        if (assetPath != null) {
          return createRedirectResponse(request, `${url.origin}${assetPath}`);
        }
        // `latest` non-wasm URLs have no versioned asset path, so redirect unapproved repos to GitHub
        if (parsedRelease == null || !isAssetAllowedRepo(parsedRelease.username, parsedRelease.repo)) {
          return createRedirectResponse(request, githubUrl);
        }
        return servePlugin(request, githubUrl, { trusted: true, shouldCacheR2: false }, ctx);
      }
      const trusted = parsedRelease != null && isTrustedRepo(parsedRelease.username, parsedRelease.repo);
      return servePlugin(request, githubUrl, {
        trusted,
        shouldCacheR2: trusted && !isLatestUrl(githubUrl),
      }, ctx);
    }

    const userLatestInfo = await tryResolveLatestJson(url);
    if (userLatestInfo != null) {
      if (userLatestInfo === 404) {
        return new Response("Not Found", {
          status: 404,
        });
      } else if ("redirect" in userLatestInfo) {
        return createRedirectResponse(request, userLatestInfo.redirect);
      } else {
        return createJsonResponse(userLatestInfo, request);
      }
    }

    if (url.pathname.startsWith("/info.json")) {
      const infoFileData = await readInfoFile(url.origin, ctx);
      return createJsonResponse(infoFileData, request);
    }

    if (url.pathname.startsWith("/cli.json")) {
      const cliInfo = await getCliInfo();
      return createJsonResponse(cliInfo, request);
    }

    if (url.pathname === "/robots.txt") {
      return new Response(robotsTxt, {
        headers: { "content-type": contentTypes.plain },
        status: 200,
      });
    }

    if (url.pathname === "/style.css") {
      return new Response(styleCSS, {
        headers: {
          "content-type": contentTypes.css,
        },
        status: 200,
      });
    }

    if (url.pathname === "/") {
      return renderHome(url.origin, ctx).then((home) =>
        new Response(home, {
          headers: {
            "content-type": contentTypes.html,
          },
          status: 200,
        })
      ).catch((err) => {
        if (err instanceof GitHubRateLimitError) {
          throw err;
        }
        return new Response(`${err.toString?.() ?? err}`, {
          headers: {
            "content-type": contentTypes.plain,
          },
          status: 500,
        });
      });
    }

    return create404Response();
  }

  async function servePlugin(
    request: Request,
    githubUrl: string,
    options: ServeOptions,
    ctx?: ExecutionContext,
  ) {
    const result = await resolveBodyWithMemoryCache(githubUrl, options, ctx);
    return new Response(result.body, {
      headers: {
        "content-type": result.contentType,
        "Access-Control-Allow-Origin": getAccessControlAllowOrigin(request),
        "Vary": "Origin",
      },
      status: result.status,
    });
  }

  async function resolveBodyWithMemoryCache(
    githubUrl: string,
    options: ServeOptions,
    ctx?: ExecutionContext,
  ): Promise<FetchBodyResult> {
    // L1: in-memory cache (trusted entries only so untrusted repos cannot evict curated plugins)
    if (options.trusted) {
      const cached = memoryCache.get(githubUrl);
      if (cached != null) {
        return { body: cached.body, status: 200, contentType: cached.contentType };
      }
    }

    const cacheKey = `${options.trusted ? "t" : "u"}:${options.shouldCacheR2 ? "1" : "0"}:${githubUrl}`;
    let pending = inFlightFetches.get(cacheKey);
    const isInitiator = pending == null;
    if (pending == null) {
      pending = fetchBody(githubUrl, options, ctx).finally(() => {
        inFlightFetches.delete(cacheKey);
      });
      inFlightFetches.set(cacheKey, pending);
    }

    const result = await pending;

    if (
      options.trusted
      && result.status === 200
      && result.body instanceof ArrayBuffer
      && result.body.byteLength <= MAX_MEM_CACHE_BODY_SIZE
    ) {
      memoryCache.set(githubUrl, { body: result.body, contentType: result.contentType });
    }

    // ReadableStreams belong to the initiating request's I/O context and cannot be
    // shared across requests, so concurrent waiters perform their own fetch
    if (result.body instanceof ReadableStream && !isInitiator) {
      return await fetchBody(githubUrl, options, ctx);
    }

    return result;
  }

  async function fetchBody(
    githubUrl: string,
    options: ServeOptions,
    ctx?: ExecutionContext,
  ): Promise<FetchBodyResult> {
    const maxBodySize = options.trusted ? MAX_TRUSTED_BODY_SIZE : MAX_UNTRUSTED_BODY_SIZE;

    // L2: R2 (only curated/approved repos are persisted in R2)
    if (options.shouldCacheR2) {
      const r2Object = await r2Get(githubUrl);
      if (r2Object != null) {
        const contentType = r2Object.httpMetadata?.contentType ?? contentTypeForUrl(githubUrl);
        if (r2Object.size <= MAX_MEM_CACHE_BODY_SIZE) {
          return { body: await r2Object.arrayBuffer(), status: 200, contentType };
        }
        // large — stream directly without buffering
        return { body: r2Object.body, status: 200, contentType };
      }
    }

    // L3: fetch from GitHub
    const response = await fetchWithRetries(githubUrl, {
      // don't need the github token here because these assets
      // are not part of the github api
      headers: { "user-agent": "dprint-plugins" },
    });
    if (!response.ok) {
      if (response.status !== 404) {
        console.error(`GitHub fetch error: ${response.status} ${response.statusText} for ${githubUrl}`);
      }
      await response.body?.cancel().catch(() => {});
      return {
        body: response.status === 404 ? "Not Found" : response.statusText || "Upstream Error",
        status: response.status,
        contentType: contentTypes.plain,
      };
    }

    const contentType = response.headers.get("content-type") ?? contentTypeForUrl(githubUrl);
    const hasContentEncoding = response.headers.has("content-encoding");
    const contentLength = hasContentEncoding
      ? undefined
      : parseContentLength(response.headers.get("content-length"));
    if (contentLength != null && contentLength > maxBodySize) {
      await response.body?.cancel();
      return createPayloadTooLargeResult();
    }

    // stream large known-length trusted assets directly to avoid buffering >16MB in Worker RAM
    if (
      options.trusted
      && contentLength != null
      && contentLength > MAX_BUFFERED_BODY_SIZE
      && response.body != null
    ) {
      const limitedStream = createByteLimitedStream(response.body, contentLength);
      if (options.shouldCacheR2 && ctx != null) {
        const [clientStream, r2Branch] = limitedStream.tee();
        const fixedStream = new FixedLengthStream(contentLength);
        const abortController = new AbortController();
        const pipePromise = r2Branch.pipeTo(fixedStream.writable, { signal: abortController.signal })
          .catch((err) => {
            if (!abortController.signal.aborted) {
              console.warn("Failed piping asset stream to R2:", err);
            }
          });
        const putPromise = r2Put(githubUrl, fixedStream.readable, contentType, () => abortController.abort());
        ctx.waitUntil(Promise.all([pipePromise, putPromise]));
        return { body: clientStream, status: 200, contentType };
      }
      return { body: limitedStream, status: 200, contentType };
    }

    const bufferLimit = Math.min(maxBodySize, MAX_BUFFERED_BODY_SIZE);
    const requireWasmMagic = !options.trusted && githubUrl.endsWith(".wasm");
    const readResult = await readArrayBufferWithLimit(response, bufferLimit, requireWasmMagic);
    if (readResult === "too-large") {
      return createPayloadTooLargeResult();
    }
    if (readResult === "invalid-wasm") {
      return {
        body: "Invalid WebAssembly plugin",
        status: 502,
        contentType: contentTypes.plain,
      };
    }
    const body = readResult;

    if (options.shouldCacheR2) {
      const r2Promise = r2Put(githubUrl, body, contentType);
      if (ctx != null) {
        ctx.waitUntil(r2Promise);
      } else {
        await r2Promise;
      }
    }

    return { body, status: 200, contentType };
  }
}

export async function resolvePluginOrSchemaUrl(url: URL) {
  const oldMapping = (oldMappings as { [oldUrl: string]: string })[url.toString()];
  if (oldMapping != null) {
    return oldMapping;
  }
  const pluginResult = await tryResolvePluginUrl(url);
  if (pluginResult != null) {
    trackPluginDownload(pluginResult);
    return pluginResult.githubUrl;
  }
  return await tryResolveSchemaUrl(url);
}

// builds a redirect that also carries the CORS header, because for
// cross-origin fetches the browser runs the CORS check on the redirect
// response itself — not just the final response it points at
function createRedirectResponse(request: Request, location: string) {
  return new Response(null, {
    status: 302,
    headers: {
      "location": location,
      "Access-Control-Allow-Origin": getAccessControlAllowOrigin(request),
      "Vary": "Origin",
    },
  });
}

function getAccessControlAllowOrigin(request: Request) {
  const origin = request.headers.get("origin");
  return origin != null && isLocalHostname(new URL(origin).hostname)
    ? origin
    : "https://dprint.dev";
}

function isLocalHostname(hostname: string) {
  return hostname === "localhost" || hostname === "127.0.0.1";
}

// pretty prints the json for a browser viewing it, which asks for html, and
// otherwise keeps it small for the cli and other programs
function createJsonResponse(data: unknown, request: Request) {
  const isBrowser = request.headers.get("accept")?.includes("text/html") ?? false;
  return new Response(JSON.stringify(data, undefined, isBrowser ? 2 : undefined), {
    headers: {
      "content-type": contentTypes.json,
      "Access-Control-Allow-Origin": getAccessControlAllowOrigin(request),
      // the text differs by whether it's a browser
      "Vary": "Origin, Accept",
    },
    status: 200,
  });
}

// converts a GitHub release URL to a local asset path
// e.g. https://github.com/dprint/dprint-plugin-prettier/releases/download/0.7.0/plugin.json
//   -> /dprint/dprint-plugin-prettier/0.7.0/asset/plugin.json
const githubReleasePattern = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/download\/([^/]+)\/(.+)$/;
const githubLatestReleasePattern = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/latest\/download\/(.+)$/;

function parseGithubReleaseUrl(githubUrl: string) {
  const versioned = githubReleasePattern.exec(githubUrl);
  if (versioned != null) {
    return { username: versioned[1]!, repo: versioned[2]!, tag: versioned[3]!, fileName: versioned[4]! };
  }
  const latest = githubLatestReleasePattern.exec(githubUrl);
  if (latest != null) {
    return { username: latest[1]!, repo: latest[2]!, tag: "latest", fileName: latest[3]! };
  }
  return undefined;
}

function githubUrlToAssetPath(githubUrl: string) {
  const match = githubReleasePattern.exec(githubUrl);
  if (match == null) {
    return undefined;
  }
  const [, username, repo, tag, fileName] = match;
  return `/${username}/${repo}/${tag}/asset/${fileName}`;
}

function createPayloadTooLargeResult(): FetchBodyResult {
  return {
    body: "Payload Too Large",
    status: 413,
    contentType: contentTypes.plain,
  };
}

function parseContentLength(value: string | null) {
  if (value == null) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    return undefined;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function createByteLimitedStream(body: ReadableStream<Uint8Array>, maxBytes: number): ReadableStream<Uint8Array> {
  let received = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        if (received > maxBytes) {
          controller.error(new Error("Upstream response exceeded allowed size."));
          return;
        }
        controller.enqueue(chunk);
      },
    }),
  );
}

async function readArrayBufferWithLimit(
  response: Response,
  maxBytes: number,
  requireWasmMagic: boolean,
): Promise<ArrayBuffer | "too-large" | "invalid-wasm"> {
  if (response.body == null) {
    return requireWasmMagic ? "invalid-wasm" : new ArrayBuffer(0);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  const magicPrefix = new Uint8Array(4);
  let magicLen = 0;
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        return "too-large";
      }
      if (requireWasmMagic && magicLen < 4) {
        const take = Math.min(4 - magicLen, value.byteLength);
        magicPrefix.set(value.subarray(0, take), magicLen);
        magicLen += take;
        if (magicLen === 4 && !hasWasmMagicBytes(magicPrefix)) {
          await reader.cancel();
          return "invalid-wasm";
        }
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (requireWasmMagic && (magicLen < 4 || !hasWasmMagicBytes(magicPrefix))) {
    return "invalid-wasm";
  }
  const result = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result.buffer;
}

function hasWasmMagicBytes(bytes: Uint8Array) {
  return bytes.byteLength >= 4
    && bytes[0] === 0x00
    && bytes[1] === 0x61
    && bytes[2] === 0x73
    && bytes[3] === 0x6d;
}

function contentTypeForUrl(url: string) {
  if (url.endsWith(".wasm")) return contentTypes.wasm;
  if (url.endsWith(".json") || url.endsWith(".exe-plugin")) return contentTypes.json;
  return contentTypes.octetStream;
}

function trackPluginDownload(result: PluginUrlResult) {
  try {
    env.DPRINT_PLUGIN_DOWNLOAD_ANALYTICS.writeDataPoint({
      indexes: [`${result.username}/${result.repo}`],
      blobs: [result.tag],
      doubles: [1],
    });
  } catch (err) {
    console.warn("Failed to write analytics:", err);
  }
}

function create404Response() {
  return new Response(null, {
    status: 404,
    statusText: "Not Found",
  });
}
