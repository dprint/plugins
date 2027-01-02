import { env } from "cloudflare:workers";
import { renderHome } from "./home.jsx";
import { homeScript } from "./homeScript.js";
import oldMappings from "./old_redirects.json" with { type: "json" };
import {
  isAssetAllowedRepo,
  isTrustedRepo,
  isUntrustedRepoRequest,
  type PluginUrlResult,
  tryResolveAssetUrl,
  tryResolveLatestJson,
  tryResolvePluginUrl,
  tryResolveSchemaUrl,
} from "./plugins.js";
import { readInfoFile } from "./readInfoFile.js";
import robotsTxt from "./robots.txt";
import styleCSS from "./style.css";
import { RealClock } from "./utils/clock.js";
import { fetchWithRetries } from "./utils/fetchWithRetries.js";
import { LruCache } from "./utils/LruCache.js";
import { getCliInfo, GitHubRateLimitError } from "./utils/mod.js";
import { isLatestUrl, r2Get, r2Head, r2Put } from "./utils/r2Cache.js";
import { RateLimiter } from "./utils/RateLimiter.js";
import { TimeoutError, withTimeout } from "./utils/withTimeout.js";

const MAX_MEM_CACHE_BODY_SIZE = 10 * 1024 * 1024; // 10MB per entry
const MAX_MEM_CACHE_TOTAL_BYTES = 24 * 1024 * 1024; // 24MB total in isolate RAM
const MAX_UNTRUSTED_BODY_SIZE = 15 * 1024 * 1024; // 15MB for uncurated third-party repos
const MAX_TRUSTED_BODY_SIZE = 100 * 1024 * 1024; // 100MB for curated/trusted repos
const MAX_BUFFERED_BODY_SIZE = 16 * 1024 * 1024; // 16MB ceiling for buffered reads in Worker RAM
const ASSET_FETCH_TIMEOUT_MS = 20_000;
const HEAD_FETCH_TIMEOUT_MS = 10_000;
const NOT_FOUND_CACHE_TTL_MS = 60_000;

const CACHE_CONTROL_IMMUTABLE = "public, max-age=31536000, immutable";
const CACHE_CONTROL_STATIC = "public, max-age=86400";
const CACHE_CONTROL_UNTRUSTED_ASSET = "public, max-age=3600";
const CACHE_CONTROL_REDIRECT = "public, max-age=3600";
const CACHE_CONTROL_LATEST_REDIRECT = "public, max-age=300";
const CACHE_CONTROL_LATEST_ASSET = "public, max-age=300, stale-while-revalidate=60";
const CACHE_CONTROL_DYNAMIC = "public, max-age=60, stale-while-revalidate=300";
const CACHE_CONTROL_NOT_FOUND = "public, max-age=60";
const CACHE_CONTROL_NO_STORE = "no-store";
const CACHE_CONTROL_PRIVATE_NO_STORE = "private, no-store";

const DEFAULT_CORS_ORIGIN = "https://dprint.dev";
const CANONICAL_ORIGIN = "https://plugins.dprint.dev";

const ASSET_CSP = "sandbox";
const HOME_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' https://fonts.googleapis.com",
  "font-src https://fonts.gstatic.com",
  "img-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const HOME_SECURITY_HEADERS = {
  "content-security-policy": HOME_CSP,
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-content-type-options": "nosniff",
};

const ASSET_SECURITY_HEADERS = {
  "content-security-policy": ASSET_CSP,
  "x-content-type-options": "nosniff",
};

interface ServeOptions {
  trusted: boolean;
  shouldCacheR2: boolean;
  contentType?: string;
}

interface ResolvedTarget {
  githubUrl: string;
  kind: "plugin" | "schema";
}

interface FetchBodyResult {
  body: ArrayBuffer | ReadableStream | string | null;
  status: number;
  contentType: string;
  cacheControl?: string;
}

const contentTypes = {
  css: "text/css; charset=utf-8",
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  plain: "text/plain; charset=utf-8",
  wasm: "application/wasm",
  octetStream: "application/octet-stream",
};

export function createRequestHandler() {
  const memoryCache = new LruCache<string, ArrayBuffer>({
    size: 50,
    maxBytes: MAX_MEM_CACHE_TOTAL_BYTES,
    sizeOf: (body) => body.byteLength,
  });
  const notFoundCache = new LruCache<string, number>({ size: 2000 });
  const inFlightFetches = new Map<string, Promise<FetchBodyResult>>();
  const fallbackClock = new RealClock();
  const fallbackGeneralLimiter = new RateLimiter(fallbackClock, { limit: 600, timeWindowMs: 60_000 });
  const fallbackUntrustedLimiter = new RateLimiter(fallbackClock, { limit: 30, timeWindowMs: 60_000 });
  return {
    async handleRequest(request: Request, ctx?: ExecutionContext) {
      let response: Response;
      try {
        response = await handleInner(request, ctx);
      } catch (err) {
        if (err instanceof GitHubRateLimitError) {
          response = createRateLimitedResponse(err.retryAfterSeconds);
        } else {
          console.error("Unhandled request error:", err);
          response = new Response("Internal Server Error", {
            status: 500,
            headers: {
              "content-type": contentTypes.plain,
              "cache-control": CACHE_CONTROL_NO_STORE,
            },
          });
        }
      }
      if (request.method === "HEAD" && response.body != null) {
        await response.body.cancel().catch(() => {});
        response = new Response(null, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      }
      if (!response.headers.has("x-content-type-options")) {
        response.headers.set("x-content-type-options", "nosniff");
      }
      return response;
    },
  };

  async function handleInner(request: Request, ctx?: ExecutionContext) {
    if (request.method === "OPTIONS") {
      return createOptionsResponse(request);
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return createMethodNotAllowedResponse();
    }

    const url = new URL(request.url);
    const canonicalOrigin = getCanonicalOrigin(url);
    const clientIp = request.headers.get("cf-connecting-ip");
    if (clientIp != null) {
      if (!(await checkRateLimit(env.GENERAL_RATE_LIMITER, fallbackGeneralLimiter, clientIp))) {
        return createRateLimitedResponse(60);
      }
      if (
        getOldMapping(url) == null
        && isUntrustedRepoRequest(url)
        && !(await checkRateLimit(env.UNTRUSTED_REPO_RATE_LIMITER, fallbackUntrustedLimiter, clientIp))
      ) {
        return createRateLimitedResponse(60);
      }
    }

    const assetResult = tryResolveAssetUrl(url);
    if (assetResult != null) {
      if (!assetResult.shouldCache) {
        return createRedirectResponse(request, assetResult.githubUrl, CACHE_CONTROL_REDIRECT);
      }
      return servePlugin(request, canonicalOrigin, assetResult.githubUrl, { trusted: true, shouldCacheR2: true }, ctx);
    }

    const target = await resolvePluginOrSchemaTarget(url);
    if (target != null) {
      const { githubUrl, kind } = target;
      const parsedRelease = parseGithubReleaseUrl(githubUrl);
      if (kind === "schema") {
        const trusted = parsedRelease != null && isTrustedRepo(parsedRelease.username, parsedRelease.repo);
        if (!trusted) {
          return createRedirectResponse(
            request,
            githubUrl,
            isLatestUrl(githubUrl) ? CACHE_CONTROL_LATEST_REDIRECT : CACHE_CONTROL_REDIRECT,
          );
        }
        return servePlugin(request, canonicalOrigin, githubUrl, {
          trusted: true,
          shouldCacheR2: !isLatestUrl(githubUrl),
          contentType: contentTypes.json,
        }, ctx);
      }
      if (!githubUrl.endsWith(".wasm")) {
        // redirect non-wasm files to asset URL so relative URLs in
        // plugin.json files resolve correctly
        const assetPath = githubUrlToAssetPath(githubUrl);
        if (assetPath != null) {
          return createRedirectResponse(request, `${canonicalOrigin}${assetPath}`, CACHE_CONTROL_REDIRECT);
        }
        // `latest` non-wasm URLs have no versioned asset path, so redirect unapproved repos to GitHub
        if (parsedRelease == null || !isAssetAllowedRepo(parsedRelease.username, parsedRelease.repo)) {
          return createRedirectResponse(request, githubUrl, CACHE_CONTROL_LATEST_REDIRECT);
        }
        return servePlugin(request, canonicalOrigin, githubUrl, { trusted: true, shouldCacheR2: false }, ctx);
      }
      const trusted = parsedRelease != null && isTrustedRepo(parsedRelease.username, parsedRelease.repo);
      return servePlugin(request, canonicalOrigin, githubUrl, {
        trusted,
        shouldCacheR2: trusted && !isLatestUrl(githubUrl),
      }, ctx);
    }

    const isBrowserJson = isBrowserAccept(request);
    const isLatestJson = url.pathname.endsWith("/latest.json");
    const jsonCachePath = isLatestJson ? url.pathname.toLowerCase() : url.pathname;
    const jsonCacheKey = getEdgeCacheKey(canonicalOrigin, jsonCachePath, isBrowserJson ? "pretty" : "compact");

    if (
      url.pathname === "/info.json"
      || url.pathname === "/cli.json"
      || isLatestJson
    ) {
      const edgeHit = await matchEdgeCache(request, jsonCacheKey, true);
      if (edgeHit != null) {
        return edgeHit;
      }
    }

    const userLatestInfo = await tryResolveLatestJson(url, canonicalOrigin);
    if (userLatestInfo != null) {
      if (userLatestInfo === 404) {
        const res = new Response("Not Found", {
          status: 404,
          headers: {
            "content-type": contentTypes.plain,
            "cache-control": CACHE_CONTROL_NOT_FOUND,
          },
        });
        await putEdgeCache(
          request,
          jsonCacheKey,
          new Response("Not Found", {
            status: 404,
            headers: {
              "content-type": contentTypes.plain,
              "cache-control": CACHE_CONTROL_NOT_FOUND,
              "x-content-type-options": "nosniff",
            },
          }),
          ctx,
        );
        return res;
      } else if ("redirect" in userLatestInfo) {
        const { response, cacheable } = createRedirectResponsePair(
          request,
          userLatestInfo.redirect,
          CACHE_CONTROL_LATEST_REDIRECT,
        );
        await putEdgeCache(request, jsonCacheKey, cacheable, ctx);
        return response;
      } else {
        const { response, cacheable } = createJsonResponsePair(userLatestInfo, request, CACHE_CONTROL_DYNAMIC);
        await putEdgeCache(request, jsonCacheKey, cacheable, ctx);
        return response;
      }
    }

    if (url.pathname === "/info.json") {
      const infoFileData = await readInfoFile(canonicalOrigin, ctx);
      const { response, cacheable } = createJsonResponsePair(infoFileData, request, CACHE_CONTROL_DYNAMIC);
      await putEdgeCache(request, jsonCacheKey, cacheable, ctx);
      return response;
    }

    if (url.pathname === "/cli.json") {
      const cliInfo = await getCliInfo();
      const { response, cacheable } = createJsonResponsePair(cliInfo, request, CACHE_CONTROL_DYNAMIC);
      await putEdgeCache(request, jsonCacheKey, cacheable, ctx);
      return response;
    }

    if (url.pathname === "/robots.txt") {
      return new Response(robotsTxt, {
        headers: {
          "content-type": contentTypes.plain,
          "cache-control": CACHE_CONTROL_STATIC,
        },
        status: 200,
      });
    }

    if (url.pathname === "/style.css") {
      return new Response(styleCSS, {
        headers: {
          "content-type": contentTypes.css,
          "cache-control": CACHE_CONTROL_STATIC,
        },
        status: 200,
      });
    }

    if (url.pathname === "/home.js") {
      return new Response(homeScript, {
        headers: {
          "content-type": contentTypes.js,
          "cache-control": CACHE_CONTROL_STATIC,
        },
        status: 200,
      });
    }

    if (url.pathname === "/") {
      const homeCacheKey = getEdgeCacheKey(canonicalOrigin, url.pathname);
      const edgeHit = await matchEdgeCache(request, homeCacheKey, false, undefined, HOME_SECURITY_HEADERS);
      if (edgeHit != null) {
        return edgeHit;
      }
      const home = await renderHome(canonicalOrigin, ctx);
      const headers = {
        "content-type": contentTypes.html,
        "cache-control": CACHE_CONTROL_DYNAMIC,
        ...HOME_SECURITY_HEADERS,
      };
      await putEdgeCache(request, homeCacheKey, new Response(home, { headers, status: 200 }), ctx);
      return new Response(home, { headers, status: 200 });
    }

    return create404Response();
  }

  async function servePlugin(
    request: Request,
    canonicalOrigin: string,
    githubUrl: string,
    options: ServeOptions,
    ctx?: ExecutionContext,
  ) {
    const safeContentType = options.contentType ?? contentTypeForUrl(githubUrl);
    // key edge cache on canonical githubUrl so owner/repo casing and short/full
    // aliases share a single cached entry
    const cacheKey = getEdgeCacheKey(canonicalOrigin, `/__cache/plugin/${encodeURIComponent(githubUrl)}`);
    if (request.method === "HEAD") {
      return servePluginHead(request, cacheKey, githubUrl, options, safeContentType);
    }
    const allowMemoryCache = options.trusted && !isLatestUrl(githubUrl);
    const hasMemoryHit = allowMemoryCache && memoryCache.get(githubUrl) != null;
    if (!hasMemoryHit) {
      const edgeHit = await matchEdgeCache(request, cacheKey, true, safeContentType, ASSET_SECURITY_HEADERS);
      if (edgeHit != null) {
        if (request.method === "GET" && edgeHit.status === 200 && options.trusted) {
          trackPluginDownloadForGithubUrl(githubUrl);
        }
        return edgeHit;
      }
    }

    const result = await resolveBodyWithMemoryCache(githubUrl, options, safeContentType, ctx);
    if (request.method === "GET" && result.status === 200 && options.trusted) {
      trackPluginDownloadForGithubUrl(githubUrl);
    }
    const cacheControl = result.cacheControl ?? getAssetCacheControl(result.status, githubUrl, options);
    const allowOrigin = getAccessControlAllowOrigin(request);
    const responseCacheControl = allowOrigin === DEFAULT_CORS_ORIGIN
      ? cacheControl
      : CACHE_CONTROL_PRIVATE_NO_STORE;

    if (
      !hasMemoryHit
      && (result.body instanceof ArrayBuffer || typeof result.body === "string")
      && cacheControl !== CACHE_CONTROL_NO_STORE
      && (result.status === 200 || result.status === 404)
    ) {
      const cacheable = new Response(result.body, {
        headers: {
          "content-type": result.contentType,
          "Access-Control-Allow-Origin": DEFAULT_CORS_ORIGIN,
          "Vary": "Origin",
          "cache-control": cacheControl,
          ...ASSET_SECURITY_HEADERS,
        },
        status: result.status,
      });
      await putEdgeCache(request, cacheKey, cacheable, ctx);
    }

    return new Response(result.body, {
      headers: {
        "content-type": result.contentType,
        "Access-Control-Allow-Origin": allowOrigin,
        "Vary": "Origin",
        "cache-control": responseCacheControl,
        ...ASSET_SECURITY_HEADERS,
      },
      status: result.status,
    });
  }

  async function servePluginHead(
    request: Request,
    cacheKey: Request,
    githubUrl: string,
    options: ServeOptions,
    safeContentType: string,
  ) {
    const allowOrigin = getAccessControlAllowOrigin(request);
    if (options.trusted && !isLatestUrl(githubUrl)) {
      const cached = memoryCache.get(githubUrl);
      if (cached != null) {
        return createPluginHeadResponse(
          200,
          safeContentType,
          cached.byteLength,
          githubUrl,
          options,
          allowOrigin,
        );
      }
    }

    const edgeHit = await matchEdgeCache(request, cacheKey, true, safeContentType, ASSET_SECURITY_HEADERS);
    if (edgeHit != null) {
      return edgeHit;
    }

    const remainingNotFoundSecs = getCachedNotFoundRemainingSeconds(githubUrl);
    if (remainingNotFoundSecs != null) {
      return createPluginHeadResponse(
        404,
        contentTypes.plain,
        undefined,
        githubUrl,
        options,
        allowOrigin,
        `public, max-age=${remainingNotFoundSecs}`,
      );
    }

    if (options.shouldCacheR2) {
      const r2Object = await r2Head(githubUrl);
      if (r2Object != null) {
        return createPluginHeadResponse(200, safeContentType, r2Object.size, githubUrl, options, allowOrigin);
      }
    }

    let response: Response;
    try {
      response = await withTimeout(async (signal) => {
        const res = await fetchWithRetries(githubUrl, {
          method: "HEAD",
          headers: { "user-agent": "dprint-plugins" },
          signal,
        }, /* retries */ 1);
        if (signal.aborted) {
          await res.body?.cancel().catch(() => {});
          throw signal.reason ?? new DOMException("Aborted", "AbortError");
        }
        return res;
      }, HEAD_FETCH_TIMEOUT_MS);
    } catch (err) {
      if (err instanceof TimeoutError) {
        console.error(`GitHub HEAD fetch timed out for ${githubUrl}`);
        return createPluginHeadResponse(504, contentTypes.plain, undefined, githubUrl, options, allowOrigin);
      }
      throw err;
    }
    await response.body?.cancel().catch(() => {});

    if (!response.ok) {
      if (response.status === 404) {
        recordNotFound(githubUrl);
      } else {
        console.error(`GitHub HEAD fetch error: ${response.status} ${response.statusText} for ${githubUrl}`);
      }
      const status = response.status === 405 ? 502 : response.status;
      return createPluginHeadResponse(status, contentTypes.plain, undefined, githubUrl, options, allowOrigin);
    }

    const maxBodySize = options.trusted ? MAX_TRUSTED_BODY_SIZE : MAX_UNTRUSTED_BODY_SIZE;
    const hasContentEncoding = response.headers.has("content-encoding");
    const contentLength = hasContentEncoding
      ? undefined
      : parseContentLength(response.headers.get("content-length"));
    if (contentLength != null && contentLength > maxBodySize) {
      return createPluginHeadResponse(413, contentTypes.plain, undefined, githubUrl, options, allowOrigin);
    }

    notFoundCache.remove(githubUrl);
    return createPluginHeadResponse(200, safeContentType, contentLength, githubUrl, options, allowOrigin);
  }

  async function resolveBodyWithMemoryCache(
    githubUrl: string,
    options: ServeOptions,
    safeContentType: string,
    ctx?: ExecutionContext,
  ): Promise<FetchBodyResult> {
    const allowMemoryCache = options.trusted && !isLatestUrl(githubUrl);
    // L1: in-memory cache (trusted versioned entries only so untrusted repos cannot evict
    // curated plugins and mutable `latest` URLs do not stay stale indefinitely in RAM)
    if (allowMemoryCache) {
      const cached = memoryCache.get(githubUrl);
      if (cached != null) {
        return {
          body: cached,
          status: 200,
          contentType: safeContentType,
        };
      }
    }

    const cacheKey = `${options.trusted ? "t" : "u"}:${options.shouldCacheR2 ? "1" : "0"}:${githubUrl}`;
    let pending = inFlightFetches.get(cacheKey);
    const isInitiator = pending == null;
    if (pending == null) {
      pending = fetchBody(githubUrl, options, safeContentType, ctx).finally(() => {
        inFlightFetches.delete(cacheKey);
      });
      inFlightFetches.set(cacheKey, pending);
    }

    const result = await pending;
    const resolvedResult = result.status === 200 && result.contentType !== safeContentType
      ? { ...result, contentType: safeContentType }
      : result;

    if (
      allowMemoryCache
      && resolvedResult.status === 200
      && resolvedResult.body instanceof ArrayBuffer
      && resolvedResult.body.byteLength <= MAX_MEM_CACHE_BODY_SIZE
    ) {
      memoryCache.set(githubUrl, resolvedResult.body);
    }

    // ReadableStreams belong to the initiating request's I/O context and cannot be
    // shared across requests, so concurrent waiters perform their own fetch
    if (resolvedResult.body instanceof ReadableStream && !isInitiator) {
      return await fetchBody(githubUrl, options, safeContentType, ctx);
    }

    return resolvedResult;
  }

  async function fetchBody(
    githubUrl: string,
    options: ServeOptions,
    safeContentType: string,
    ctx?: ExecutionContext,
  ): Promise<FetchBodyResult> {
    const remainingNotFoundSecs = getCachedNotFoundRemainingSeconds(githubUrl);
    if (remainingNotFoundSecs != null) {
      return {
        body: "Not Found",
        status: 404,
        contentType: contentTypes.plain,
        cacheControl: `public, max-age=${remainingNotFoundSecs}`,
      };
    }

    const maxBodySize = options.trusted ? MAX_TRUSTED_BODY_SIZE : MAX_UNTRUSTED_BODY_SIZE;

    // L2: R2 (only curated/approved repos are persisted in R2)
    if (options.shouldCacheR2) {
      const r2Object = await r2Get(githubUrl);
      if (r2Object != null) {
        if (r2Object.size <= MAX_MEM_CACHE_BODY_SIZE) {
          return { body: await r2Object.arrayBuffer(), status: 200, contentType: safeContentType };
        }
        // large — stream directly without buffering
        return { body: r2Object.body, status: 200, contentType: safeContentType };
      }
    }

    // L3: fetch from GitHub
    let fetched: FetchBodyResult;
    try {
      fetched = await withTimeout(async (signal) => {
        const response = await fetchWithRetries(githubUrl, {
          // don't need the github token here because these assets
          // are not part of the github api
          headers: { "user-agent": "dprint-plugins" },
          signal,
        }, /* retries */ 1);
        if (signal.aborted) {
          await response.body?.cancel().catch(() => {});
          throw signal.reason ?? new DOMException("Aborted", "AbortError");
        }
        if (!response.ok) {
          if (response.status === 404) {
            recordNotFound(githubUrl);
          } else {
            console.error(`GitHub fetch error: ${response.status} ${response.statusText} for ${githubUrl}`);
          }
          await response.body?.cancel().catch(() => {});
          return {
            body: response.status === 404 ? "Not Found" : response.statusText || "Upstream Error",
            status: response.status,
            contentType: contentTypes.plain,
          };
        }

        const contentType = safeContentType;
        const hasContentEncoding = response.headers.has("content-encoding");
        const contentLength = hasContentEncoding
          ? undefined
          : parseContentLength(response.headers.get("content-length"));
        if (contentLength != null && contentLength > maxBodySize) {
          await response.body?.cancel().catch(() => {});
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
        const readResult = await readArrayBufferWithLimit(response, bufferLimit, requireWasmMagic, signal);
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
        return { body: readResult, status: 200, contentType };
      }, ASSET_FETCH_TIMEOUT_MS);
    } catch (err) {
      if (err instanceof TimeoutError) {
        console.error(`GitHub fetch timed out for ${githubUrl}`);
        return {
          body: "Gateway Timeout",
          status: 504,
          contentType: contentTypes.plain,
        };
      }
      throw err;
    }

    if (fetched.status === 200) {
      notFoundCache.remove(githubUrl);
    }

    if (options.shouldCacheR2 && fetched.status === 200 && fetched.body instanceof ArrayBuffer) {
      const r2Promise = r2Put(githubUrl, fetched.body, fetched.contentType);
      if (ctx != null) {
        ctx.waitUntil(r2Promise);
      } else {
        await r2Promise;
      }
    }

    return fetched;
  }

  function getCachedNotFoundRemainingSeconds(githubUrl: string) {
    const expiresAt = notFoundCache.get(githubUrl);
    if (expiresAt == null) {
      return undefined;
    }
    const remainingMs = expiresAt - Date.now();
    if (remainingMs <= 0) {
      notFoundCache.remove(githubUrl);
      return undefined;
    }
    return Math.ceil(remainingMs / 1000);
  }

  function recordNotFound(githubUrl: string) {
    notFoundCache.set(githubUrl, Date.now() + NOT_FOUND_CACHE_TTL_MS);
  }
}

export async function resolvePluginOrSchemaUrl(url: URL) {
  return (await resolvePluginOrSchemaTarget(url))?.githubUrl;
}

async function resolvePluginOrSchemaTarget(url: URL): Promise<ResolvedTarget | undefined> {
  const oldMapping = getOldMapping(url);
  if (oldMapping != null) {
    return {
      githubUrl: oldMapping,
      kind: oldMapping.endsWith("/schema.json") ? "schema" : "plugin",
    };
  }
  const pluginResult = await tryResolvePluginUrl(url);
  if (pluginResult != null) {
    return { githubUrl: pluginResult.githubUrl, kind: "plugin" };
  }
  const schemaUrl = await tryResolveSchemaUrl(url);
  if (schemaUrl != null) {
    return { githubUrl: schemaUrl, kind: "schema" };
  }
  return undefined;
}

// builds a redirect that also carries the CORS header, because for
// cross-origin fetches the browser runs the CORS check on the redirect
// response itself — not just the final response it points at
function createRedirectResponse(request: Request, location: string, cacheControl: string) {
  return createRedirectResponsePair(request, location, cacheControl).response;
}

function createRedirectResponsePair(request: Request, location: string, cacheControl: string) {
  const allowOrigin = getAccessControlAllowOrigin(request);
  const response = new Response(null, {
    status: 302,
    headers: {
      "location": location,
      "Access-Control-Allow-Origin": allowOrigin,
      "Vary": "Origin",
      "cache-control": allowOrigin === DEFAULT_CORS_ORIGIN ? cacheControl : CACHE_CONTROL_PRIVATE_NO_STORE,
    },
  });
  const cacheable = new Response(null, {
    status: 302,
    headers: {
      "location": location,
      "Access-Control-Allow-Origin": DEFAULT_CORS_ORIGIN,
      "Vary": "Origin",
      "cache-control": cacheControl,
      "x-content-type-options": "nosniff",
    },
  });
  return { response, cacheable };
}

function getAccessControlAllowOrigin(request: Request) {
  const origin = request.headers.get("origin");
  if (origin == null) {
    return DEFAULT_CORS_ORIGIN;
  }
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return DEFAULT_CORS_ORIGIN;
  }
  if (
    parsed.origin === origin
    && (parsed.protocol === "http:" || parsed.protocol === "https:")
    && isLocalHostname(parsed.hostname)
  ) {
    return parsed.origin;
  }
  return DEFAULT_CORS_ORIGIN;
}

function isLocalHostname(hostname: string) {
  return hostname === "localhost" || hostname === "127.0.0.1";
}

function isBrowserAccept(request: Request) {
  return request.headers.get("accept")?.includes("text/html") ?? false;
}

// pretty prints the json for a browser viewing it, which asks for html, and
// otherwise keeps it small for the cli and other programs
function createJsonResponsePair(data: unknown, request: Request, cacheControl: string) {
  const isBrowser = isBrowserAccept(request);
  const allowOrigin = getAccessControlAllowOrigin(request);
  const body = JSON.stringify(data, undefined, isBrowser ? 2 : undefined);
  const response = new Response(body, {
    headers: {
      "content-type": contentTypes.json,
      "Access-Control-Allow-Origin": allowOrigin,
      // the text differs by whether it's a browser
      "Vary": "Origin, Accept",
      "cache-control": allowOrigin === DEFAULT_CORS_ORIGIN ? cacheControl : CACHE_CONTROL_PRIVATE_NO_STORE,
    },
    status: 200,
  });
  const cacheable = new Response(body, {
    headers: {
      "content-type": contentTypes.json,
      "Access-Control-Allow-Origin": DEFAULT_CORS_ORIGIN,
      "Vary": "Origin, Accept",
      "cache-control": cacheControl,
      "x-content-type-options": "nosniff",
    },
    status: 200,
  });
  return { response, cacheable };
}

function createPluginHeadResponse(
  status: number,
  contentType: string,
  contentLength: number | undefined,
  githubUrl: string,
  options: ServeOptions,
  allowOrigin: string,
  cacheControlOverride?: string,
) {
  const cacheControl = cacheControlOverride ?? getAssetCacheControl(status, githubUrl, options);
  const headers: Record<string, string> = {
    "content-type": contentType,
    "Access-Control-Allow-Origin": allowOrigin,
    "Vary": "Origin",
    "cache-control": allowOrigin === DEFAULT_CORS_ORIGIN ? cacheControl : CACHE_CONTROL_PRIVATE_NO_STORE,
    ...ASSET_SECURITY_HEADERS,
  };
  if (contentLength != null) {
    headers["content-length"] = String(contentLength);
  }
  return new Response(null, { status, headers });
}

function createOptionsResponse(request: Request) {
  const allowOrigin = getAccessControlAllowOrigin(request);
  return new Response(null, {
    status: 204,
    headers: {
      "allow": "GET, HEAD, OPTIONS",
      "Access-Control-Allow-Origin": allowOrigin,
      "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin",
      "cache-control": allowOrigin === DEFAULT_CORS_ORIGIN ? CACHE_CONTROL_STATIC : CACHE_CONTROL_PRIVATE_NO_STORE,
    },
  });
}

function createMethodNotAllowedResponse() {
  return new Response("Method Not Allowed", {
    status: 405,
    headers: {
      "allow": "GET, HEAD, OPTIONS",
      "content-type": contentTypes.plain,
      "cache-control": CACHE_CONTROL_NO_STORE,
    },
  });
}

function createRateLimitedResponse(retryAfterSeconds: number) {
  return new Response("Too Many Requests", {
    status: 429,
    headers: {
      "content-type": contentTypes.plain,
      "retry-after": String(retryAfterSeconds),
      "cache-control": CACHE_CONTROL_NO_STORE,
    },
  });
}

async function checkRateLimit(
  binding: RateLimit | undefined,
  fallback: RateLimiter,
  key: string,
): Promise<boolean> {
  if (binding != null) {
    try {
      const outcome = await binding.limit({ key });
      return outcome.success;
    } catch (err) {
      console.warn("Rate limit binding error:", err);
    }
  }
  return fallback.isAllowed(key);
}

function getAssetCacheControl(status: number, githubUrl: string, options: ServeOptions) {
  if (status === 404) {
    return CACHE_CONTROL_NOT_FOUND;
  }
  if (status !== 200) {
    return CACHE_CONTROL_NO_STORE;
  }
  if (isLatestUrl(githubUrl)) {
    return CACHE_CONTROL_LATEST_ASSET;
  }
  return options.trusted ? CACHE_CONTROL_IMMUTABLE : CACHE_CONTROL_UNTRUSTED_ASSET;
}

function getCanonicalOrigin(url: URL) {
  if ((url.protocol === "http:" || url.protocol === "https:") && isLocalHostname(url.hostname)) {
    return url.origin;
  }
  return CANONICAL_ORIGIN;
}

function getOldMapping(url: URL) {
  return (oldMappings as { [oldUrl: string]: string })[`${CANONICAL_ORIGIN}${url.pathname}`.toLowerCase()];
}

// canonical cache key ignoring client query strings so arbitrary query params cannot bust edge cache
function getEdgeCacheKey(origin: string, pathname: string, variant?: string) {
  const cacheUrl = variant == null
    ? `${origin}${pathname}`
    : `${origin}${pathname}?__v=${encodeURIComponent(variant)}`;
  return new Request(cacheUrl, { method: "GET" });
}

function getDefaultCache(): Cache | undefined {
  return (caches as unknown as { default?: Cache }).default;
}

async function matchEdgeCache(
  request: Request,
  cacheKey: Request,
  includeCors: boolean,
  overrideContentType?: string,
  extraHeaders?: Record<string, string>,
): Promise<Response | undefined> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return undefined;
  }
  const cache = getDefaultCache();
  if (cache == null) {
    return undefined;
  }
  const allowOrigin = includeCors ? getAccessControlAllowOrigin(request) : undefined;
  let cached: Response | undefined;
  try {
    cached = await cache.match(cacheKey);
    if (cached == null) {
      return undefined;
    }
    const headers = new Headers(cached.headers);
    if (overrideContentType != null && cached.status === 200) {
      headers.set("content-type", overrideContentType);
    }
    if (extraHeaders != null) {
      for (const [name, value] of Object.entries(extraHeaders)) {
        headers.set(name, value);
      }
    }
    if (allowOrigin != null && headers.has("Access-Control-Allow-Origin")) {
      headers.set("Access-Control-Allow-Origin", allowOrigin);
      if (allowOrigin !== DEFAULT_CORS_ORIGIN) {
        headers.set("cache-control", CACHE_CONTROL_PRIVATE_NO_STORE);
      }
    }
    if (request.method === "HEAD") {
      await cached.body?.cancel().catch(() => {});
      return new Response(null, { status: cached.status, headers });
    }
    return new Response(cached.body, { status: cached.status, headers });
  } catch (err) {
    await cached?.body?.cancel().catch(() => {});
    console.warn("Edge cache match error:", err);
    return undefined;
  }
}

async function putEdgeCache(
  request: Request,
  cacheKey: Request,
  cacheableResponse: Response,
  ctx?: ExecutionContext,
) {
  if (request.method !== "GET") {
    await cacheableResponse.body?.cancel().catch(() => {});
    return;
  }
  const cache = getDefaultCache();
  if (cache == null) {
    await cacheableResponse.body?.cancel().catch(() => {});
    return;
  }
  const cacheControl = cacheableResponse.headers.get("cache-control");
  if (cacheControl == null || cacheControl.includes("no-store") || cacheControl.includes("private")) {
    await cacheableResponse.body?.cancel().catch(() => {});
    return;
  }
  const putPromise = cache.put(cacheKey, cacheableResponse).catch((err) => {
    console.warn("Edge cache put error:", err);
  });
  if (ctx != null) {
    ctx.waitUntil(putPromise);
  } else {
    await putPromise;
  }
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
  signal: AbortSignal,
): Promise<ArrayBuffer | "too-large" | "invalid-wasm"> {
  if (signal.aborted) {
    await response.body?.cancel().catch(() => {});
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  if (response.body == null) {
    return requireWasmMagic ? "invalid-wasm" : new ArrayBuffer(0);
  }
  const reader = response.body.getReader();
  const onAbort = () => {
    reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  const magicPrefix = new Uint8Array(4);
  let magicLen = 0;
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
    signal.removeEventListener("abort", onAbort);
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
  const lower = url.toLowerCase();
  if (lower.endsWith(".wasm")) return contentTypes.wasm;
  if (lower.endsWith(".json") || lower.endsWith(".exe-plugin")) return contentTypes.json;
  return contentTypes.octetStream;
}

function trackPluginDownloadForGithubUrl(githubUrl: string) {
  const parsed = parseGithubReleaseUrl(githubUrl);
  if (parsed == null || !isTrackablePluginFile(parsed.fileName)) {
    return;
  }
  trackPluginDownload({
    githubUrl,
    username: parsed.username.toLowerCase(),
    repo: parsed.repo.toLowerCase(),
    tag: parsed.tag,
  });
}

function isTrackablePluginFile(fileName: string) {
  const lower = fileName.toLowerCase();
  return lower.endsWith(".wasm") || lower === "plugin.json" || lower.endsWith(".exe-plugin");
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
    headers: {
      "cache-control": CACHE_CONTROL_NOT_FOUND,
    },
  });
}
