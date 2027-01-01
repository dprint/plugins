import { expect, it } from "vitest";
import { LruCache, LruCacheWithExpiry } from "./LruCache.js";

it("LruCache - keeps only most recent", () => {
  const cache = new LruCache<number, number>({ size: 2 });
  cache.set(1, 1);
  cache.set(2, 2);
  expect(cache.get(1)).toEqual(1);
  expect(cache.get(2)).toEqual(2);
  cache.set(3, 3);
  expect(cache.get(1)).toEqual(undefined);
  expect(cache.get(3)).toEqual(3);
  expect(cache.get(2)).toEqual(2); // most recent
  cache.set(4, 4);
  expect(cache.get(3)).toEqual(undefined);
  expect(cache.get(2)).toEqual(2);
  expect(cache.get(4)).toEqual(4);

  // adding the same one over and over shouldn't cause anything
  cache.set(4, 4);
  cache.set(4, 4);
  cache.set(4, 4);
  expect(cache.get(4)).toEqual(4);
  expect(cache.get(2)).toEqual(2);
  cache.set(4, 4);
  cache.set(5, 5);
  expect(cache.get(2)).toEqual(undefined);
  expect(cache.get(4)).toEqual(4);
  expect(cache.get(5)).toEqual(5);

  // now ensure removing works
  cache.remove(5);
  expect(cache.get(5)).toEqual(undefined);
  cache.set(2, 2);
  expect(cache.get(4)).toEqual(4);
  expect(cache.get(2)).toEqual(2);
});

it("LruCache - enforces maxBytes across entries", () => {
  const cache = new LruCache<string, Uint8Array>({
    size: 10,
    maxBytes: 10,
    sizeOf: (v) => v.byteLength,
  });

  cache.set("a", new Uint8Array(6));
  cache.set("b", new Uint8Array(4));
  expect(cache.totalBytes).toEqual(10);
  expect(cache.get("a")?.byteLength).toEqual(6);

  // inserting 4 bytes evicts LRU ("b", since "a" was touched), leaving "a" (6) + "c" (4) = 10
  cache.set("c", new Uint8Array(4));
  expect(cache.get("b")).toEqual(undefined);
  expect(cache.get("a")?.byteLength).toEqual(6);
  expect(cache.get("c")?.byteLength).toEqual(4);
  expect(cache.totalBytes).toEqual(10);

  // updating an existing entry to a larger size evicts other entries to stay within maxBytes
  cache.set("c", new Uint8Array(8));
  expect(cache.get("a")).toEqual(undefined);
  expect(cache.get("c")?.byteLength).toEqual(8);
  expect(cache.totalBytes).toEqual(8);

  // single entry larger than maxBytes is not cached (and removes any previous entry for that key)
  cache.set("c", new Uint8Array(11));
  expect(cache.get("c")).toEqual(undefined);
  expect(cache.totalBytes).toEqual(0);
});

it("LruCache - preserves linked-list integrity across moveToFront, remove, and repeated evictions", () => {
  const cache = new LruCache<string, Uint8Array>({
    size: 5,
    maxBytes: 10,
    sizeOf: (v) => v.byteLength,
  });

  // regression for stale prev/next pointers after moveToFront + eviction
  cache.set("a", new Uint8Array(4));
  cache.set("b", new Uint8Array(4));
  cache.set("a", new Uint8Array(8)); // moves "a" to front, evicts "b"
  expect(cache.get("b")).toEqual(undefined);
  expect(cache.totalBytes).toEqual(8);

  cache.set("c", new Uint8Array(6)); // evicts "a"
  expect(cache.get("a")).toEqual(undefined);
  expect(cache.totalBytes).toEqual(6);

  cache.set("d", new Uint8Array(6)); // evicts "c"
  expect(cache.get("c")).toEqual(undefined);
  expect(cache.get("d")?.byteLength).toEqual(6);
  expect(cache.totalBytes).toEqual(6);

  // get() moves non-head to front, then remove() cleanly clears head
  cache.set("e", new Uint8Array(4));
  expect(cache.get("d")?.byteLength).toEqual(6);
  cache.remove("d");
  expect(cache.get("d")).toEqual(undefined);
  expect(cache.get("e")?.byteLength).toEqual(4);
  expect(cache.totalBytes).toEqual(4);
});

it("LruCacheWithExpiry - expires values after a time", async () => {
  let currentTime = 0;
  const cache = new LruCacheWithExpiry({
    size: 2,
    expiryMs: 100,
    getTime: () => currentTime,
  });

  expect(await cache.getOrSet(1, () => Promise.resolve(1))).toEqual(1);
  expect(await cache.getOrSet(1, () => Promise.resolve(2))).toEqual(1);
  currentTime = 100;
  expect(await cache.getOrSet(1, () => Promise.resolve(2))).toEqual(1);
  currentTime = 101;
  expect(await cache.getOrSet(1, () => Promise.resolve(2))).toEqual(2);

  currentTime = 1000;
  expect(await cache.getOrSet(1, () => Promise.resolve(1))).toEqual(1);
  currentTime = 1025;
  expect(await cache.getOrSet(2, () => Promise.resolve(2))).toEqual(2);
  currentTime = 1050;
  expect(await cache.getOrSet(3, () => Promise.resolve(3))).toEqual(3);
  expect(await cache.getOrSet(1, () => Promise.resolve(11))).toEqual(11);
  expect(await cache.getOrSet(3, () => Promise.resolve(13))).toEqual(3);
  expect(await cache.getOrSet(2, () => Promise.resolve(12))).toEqual(12);
  currentTime = 1150;
  expect(await cache.getOrSet(3, () => Promise.resolve(13))).toEqual(3);
  currentTime = 1151;
  expect(await cache.getOrSet(3, () => Promise.reject(new Error()))).toEqual(3);
  expect(await cache.getOrSet(3, () => Promise.resolve(13))).toEqual(13);
});

it("LruCacheWithExpiry - deduplicates concurrent in-flight fetches", async () => {
  const cache = new LruCacheWithExpiry<string, number>({ size: 2, expiryMs: 100 });
  let calls = 0;
  let release!: () => void;

  const trySet = () => {
    calls++;
    return new Promise<number>((resolve) => {
      release = () => resolve(42);
    });
  };

  const p1 = cache.getOrSet("a", trySet);
  const p2 = cache.getOrSet("a", trySet);
  release();
  expect(await Promise.all([p1, p2])).toEqual([42, 42]);
  expect(calls).toEqual(1);
});

it("LruCacheWithExpiry - cleans up in-flight state after rejected cache miss", async () => {
  const cache = new LruCacheWithExpiry<string, number>({ size: 2, expiryMs: 100 });
  await expect(cache.getOrSet("a", () => Promise.reject(new Error("fail")))).rejects.toThrow("fail");
  expect(await cache.getOrSet("a", () => Promise.resolve(99))).toEqual(99);
});

it("LruCacheWithExpiry - backs off retries after stale refresh fails", async () => {
  let currentTime = 0;
  const cache = new LruCacheWithExpiry<string, number>({
    size: 2,
    expiryMs: 100,
    errorBackoffMs: 50,
    getTime: () => currentTime,
  });

  expect(await cache.getOrSet("a", () => Promise.resolve(1))).toEqual(1);

  currentTime = 101;
  let calls = 0;
  const failing = () => {
    calls++;
    return Promise.reject(new Error("boom"));
  };
  expect(await cache.getOrSet("a", failing)).toEqual(1);
  expect(calls).toEqual(1);

  // within errorBackoffMs, returns stale without invoking trySet
  currentTime = 150;
  expect(
    await cache.getOrSet("a", () => {
      calls++;
      return Promise.resolve(2);
    }),
  ).toEqual(1);
  expect(calls).toEqual(1);

  // after errorBackoffMs, retries normally
  currentTime = 152;
  expect(
    await cache.getOrSet("a", () => {
      calls++;
      return Promise.resolve(2);
    }),
  ).toEqual(2);
  expect(calls).toEqual(2);
});
