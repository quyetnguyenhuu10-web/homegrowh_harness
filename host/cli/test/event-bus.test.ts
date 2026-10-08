import { expect, test } from "bun:test";

import { EventBus, hostEvent } from "../src/event-bus.js";
import { deferred } from "./helpers.js";

test("event bus has one asynchronous FIFO dispatcher", async () => {
  const bus = new EventBus();
  const gate = deferred<void>();
  const seen: string[] = [];

  bus.subscribe(async event => {
    seen.push(`start:${event.type}`);
    if (event.type === "first") await gate.promise;
    seen.push(`end:${event.type}`);
  });

  const first = bus.emit(hostEvent("first", {}));
  const second = bus.emit(hostEvent("second", {}));

  expect(seen).toEqual([]);
  await Promise.resolve();
  expect(seen).toEqual(["start:first"]);

  gate.resolve();
  await Promise.all([first, second]);
  expect(seen).toEqual(["start:first", "end:first", "start:second", "end:second"]);
});

test("event bus rejects a second dispatcher", () => {
  const bus = new EventBus();
  bus.subscribe(() => {});
  expect(() => bus.subscribe(() => {})).toThrow("EventBus already has a dispatcher");
});

test("a failed event does not block the next event", async () => {
  const bus = new EventBus();
  const seen: string[] = [];
  bus.subscribe(event => {
    seen.push(event.type);
    if (event.type === "bad") throw new Error("bad event");
  });

  await expect(bus.emit(hostEvent("bad", {}))).rejects.toThrow("bad event");
  await bus.emit(hostEvent("good", {}));
  await bus.drain();
  expect(seen).toEqual(["bad", "good"]);
});
