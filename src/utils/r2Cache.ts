import { env } from "cloudflare:workers";

const GITHUB_PREFIX = "https://github.com/";

function toR2Key(githubUrl: string) {
  if (githubUrl.startsWith(GITHUB_PREFIX)) {
    const rest = githubUrl.slice(GITHUB_PREFIX.length);
    // GitHub owner and repo names are case-insensitive, while release tags and
    // asset names are case-sensitive
    const parts = rest.split("/");
    if (parts.length >= 2) {
      parts[0] = parts[0]!.toLowerCase();
      parts[1] = parts[1]!.toLowerCase();
      return parts.join("/");
    }
    return rest;
  }
  return githubUrl;
}

export function isLatestUrl(githubUrl: string) {
  return githubUrl.includes("/releases/latest/");
}

export async function r2Head(githubUrl: string): Promise<R2Object | null> {
  if (isLatestUrl(githubUrl)) {
    return null;
  }
  try {
    return await env.PLUGIN_CACHE.head(toR2Key(githubUrl));
  } catch (err) {
    console.warn("R2 head error:", err);
    return null;
  }
}

export async function r2Get(githubUrl: string): Promise<R2ObjectBody | null> {
  if (isLatestUrl(githubUrl)) {
    return null;
  }
  try {
    return await env.PLUGIN_CACHE.get(toR2Key(githubUrl));
  } catch (err) {
    console.warn("R2 get error:", err);
    return null;
  }
}

export async function r2Put(
  githubUrl: string,
  body: ArrayBuffer | ReadableStream,
  contentType: string,
  onError?: () => void,
): Promise<void> {
  if (isLatestUrl(githubUrl)) {
    onError?.();
    await cancelIfStream(body);
    return;
  }
  try {
    await env.PLUGIN_CACHE.put(toR2Key(githubUrl), body, {
      httpMetadata: { contentType },
    });
  } catch (err) {
    console.warn("R2 put error:", err);
    onError?.();
    await cancelIfStream(body);
  }
}

async function cancelIfStream(body: ArrayBuffer | ReadableStream) {
  if (body instanceof ReadableStream && !body.locked) {
    await body.cancel().catch(() => {});
  }
}
