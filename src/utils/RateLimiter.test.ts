import { expect, it } from "vitest";
import { Clock } from "./clock.js";
import { RateLimiter } from "./RateLimiter.js";

it("rate limits", () => {
  let time = 0;
  const clock: Clock = {
    getTime() {
      return time;
    },
  };
  const rateLimiter = new RateLimiter(clock, {
    limit: 2,
    timeWindowMs: 1000,
  });

  expect(rateLimiter.isAllowed("127.0.0.1")).toBeTruthy();
  time += 100;
  expect(rateLimiter.isAllowed("127.0.0.1")).toBeTruthy();
  expect(rateLimiter.isAllowed("127.0.0.1")).toBeFalsy();
  time += 500;
  expect(rateLimiter.isAllowed("127.0.0.1")).toBeFalsy();
  time += 500;
  expect(rateLimiter.isAllowed("127.0.0.1")).toBeTruthy();
  expect(rateLimiter.isAllowed("127.0.0.1")).toBeFalsy();
  time += 500;
  expect(rateLimiter.isAllowed("127.0.0.1")).toBeTruthy();
  expect(rateLimiter.isAllowed("127.0.0.1")).toBeFalsy();
  expect(rateLimiter.isAllowed("127.0.0.2")).toBeTruthy();
});

it("prunes all expired timestamps after an idle period", () => {
  let time = 0;
  const clock: Clock = {
    getTime() {
      return time;
    },
  };
  const rateLimiter = new RateLimiter(clock, {
    limit: 3,
    timeWindowMs: 1000,
  });

  expect(rateLimiter.isAllowed("10.0.0.1")).toBe(true);
  expect(rateLimiter.isAllowed("10.0.0.1")).toBe(true);
  expect(rateLimiter.isAllowed("10.0.0.1")).toBe(true);
  expect(rateLimiter.isAllowed("10.0.0.1")).toBe(false);

  // after the entire window expires, all 3 slots should be available again
  time = 2000;
  expect(rateLimiter.isAllowed("10.0.0.1")).toBe(true);
  expect(rateLimiter.isAllowed("10.0.0.1")).toBe(true);
  expect(rateLimiter.isAllowed("10.0.0.1")).toBe(true);
  expect(rateLimiter.isAllowed("10.0.0.1")).toBe(false);
});
