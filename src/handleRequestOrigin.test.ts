import { afterEach, expect, it, vi } from "vitest";
import { createRequestHandler } from "./handleRequest.js";
import * as home from "./home.jsx";
import { GitHubRateLimitError, resetGitHubStateForTesting } from "./utils/github.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetGitHubStateForTesting();
});

it("handles Origin: null and malformed or non-http localhost origins safely", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(JSON.stringify({ tag_name: "0.50.0" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    ),
  );

  const { handleRequest } = createRequestHandler();

  for (
    const origin of [
      "null",
      "not-a-url",
      "://broken",
      "ftp://localhost:3000",
      "http://localhost:3000/extra-path",
      "http://user@localhost:3000",
      "https://evil-localhost.example",
    ]
  ) {
    const redirectRes = await handleRequest(
      new Request("https://plugins.dprint.dev/dprint/malva/latest.json", {
        headers: { origin },
      }),
    );
    expect(redirectRes.status, origin).toEqual(302);
    expect(redirectRes.headers.get("access-control-allow-origin"), origin).toEqual("https://dprint.dev");
    expect(redirectRes.headers.get("cache-control"), origin).toEqual("public, max-age=300");

    const cliRes = await handleRequest(
      new Request("https://plugins.dprint.dev/cli.json", {
        headers: { origin },
      }),
    );
    expect(cliRes.status, origin).toEqual(200);
    expect(cliRes.headers.get("access-control-allow-origin"), origin).toEqual("https://dprint.dev");
    await cliRes.text();
  }

  // valid http/https localhost and 127.0.0.1 origins are reflected with private, no-store
  for (const localOrigin of ["http://localhost:3000", "https://localhost", "http://127.0.0.1:8080"]) {
    const res = await handleRequest(
      new Request("https://plugins.dprint.dev/dprint/malva/latest.json", {
        headers: { origin: localOrigin },
      }),
    );
    expect(res.status, localOrigin).toEqual(302);
    expect(res.headers.get("access-control-allow-origin"), localOrigin).toEqual(localOrigin);
    expect(res.headers.get("cache-control"), localOrigin).toEqual("private, no-store");
  }
});

it("catches unexpected errors at the top level and returns a generic 500 without leaking details", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new Error("secret internal upstream detail"))));

  const { handleRequest } = createRequestHandler();
  const res = await handleRequest(new Request("https://plugins.dprint.dev/someone/broken-latest-err/latest.json"));
  expect(res.status).toEqual(500);
  expect(res.headers.get("cache-control")).toEqual("no-store");
  expect(await res.text()).toEqual("Internal Server Error");
});

it("does not leak raw error text when rendering / fails and preserves 429 on GitHubRateLimitError", async () => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const renderSpy = vi.spyOn(home, "renderHome").mockRejectedValueOnce(new Error("secret internal render failure"));

  const { handleRequest } = createRequestHandler();
  const res = await handleRequest(new Request("https://plugins.dprint.dev/"));
  expect(res.status).toEqual(500);
  expect(res.headers.get("cache-control")).toEqual("no-store");
  expect(res.headers.get("x-content-type-options")).toEqual("nosniff");
  const text = await res.text();
  expect(text).toEqual("Internal Server Error");
  expect(text).not.toContain("secret internal render failure");
  expect(errorSpy).toHaveBeenCalled();

  renderSpy.mockRejectedValueOnce(new GitHubRateLimitError(12));
  const rateLimited = await handleRequest(new Request("https://plugins.dprint.dev/"));
  expect(rateLimited.status).toEqual(429);
  expect(rateLimited.headers.get("retry-after")).toEqual("12");
  await rateLimited.text();
});
