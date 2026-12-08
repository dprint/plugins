// test only: npm rate limits the shared CI runners, so tests answer npm
// requests from here rather than hitting it for every package
import { vi } from "vitest";

export interface FakeNpmPackage {
  version: string;
  downloads: number;
}

/**
 * Stubs `fetch` so that requests to npm's registry and downloads API are
 * answered from `packages`, and everything else goes out as usual. Undo it
 * with `vi.unstubAllGlobals()`.
 *
 * Returns the npm urls requested.
 */
export function fakeNpm(packages: Record<string, FakeNpmPackage> = {}) {
  const requestedUrls: string[] = [];
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "registry.npmjs.org") {
      requestedUrls.push(url.href);
      // `/<name>/latest`, where a scoped name has a slash of its own
      const name = decodeURIComponent(url.pathname.slice(1).replace(/\/latest$/, ""));
      const pkg = packages[name];
      return pkg == null ? new Response("Not Found", { status: 404 }) : Response.json({ version: pkg.version });
    }
    if (url.hostname === "api.npmjs.org") {
      requestedUrls.push(url.href);
      const name = decodeURIComponent(url.pathname.replace(/^\/downloads\/point\/last-month\//, ""));
      const pkg = packages[name];
      return pkg == null
        ? Response.json({ error: `package ${name} not found` }, { status: 404 })
        : Response.json({ downloads: pkg.downloads, package: name });
    }
    return await realFetch(input, init);
  });
  return requestedUrls;
}
