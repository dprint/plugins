import { expect, it } from "vitest";
import { createSynchronizedActioner, QueueFullError } from "./synchronizedActioner.js";

it("runs actions sequentially", async () => {
  const actioner = createSynchronizedActioner();
  const events: string[] = [];

  let releaseFirst!: () => void;
  const first = actioner.doAction(async () => {
    events.push("start-1");
    await new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    events.push("end-1");
    return 1;
  });
  const second = actioner.doAction(async () => {
    events.push("start-2");
    return 2;
  });

  await Promise.resolve();
  expect(events).toEqual(["start-1"]);
  releaseFirst();
  expect(await Promise.all([first, second])).toEqual([1, 2]);
  expect(events).toEqual(["start-1", "end-1", "start-2"]);
});

it("rejects with QueueFullError when maxQueueSize is reached", async () => {
  const actioner = createSynchronizedActioner({ maxQueueSize: 2 });
  let releaseFirst!: () => void;
  const first = actioner.doAction(
    () =>
      new Promise<string>((resolve) => {
        releaseFirst = () => resolve("first");
      }),
  );
  const second = actioner.doAction(async () => "second");

  await expect(actioner.doAction(async () => "third")).rejects.toBeInstanceOf(QueueFullError);

  releaseFirst();
  expect(await Promise.all([first, second])).toEqual(["first", "second"]);

  // capacity is freed after queued actions finish
  expect(await actioner.doAction(async () => "fourth")).toEqual("fourth");
});
