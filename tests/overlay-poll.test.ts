import { strict as assert } from "node:assert";
import { test } from "node:test";
import { OverlayPoll } from "../src/overlay-poll.ts";
import type { FollowFrame } from "../src/overlay-poll.ts";

function fixture() {
  let seq = 0, calls = 0;
  let resolve: ((frame: FollowFrame) => void) | undefined;
  let reject: (() => void) | undefined;
  const timers = new Map<number, () => void>();
  const frames: FollowFrame[] = [];
  const controller = new OverlayPoll({
    schedule: (callback, delay) => { assert.equal(delay, 50); timers.set(++seq, callback); return seq; },
    cancel: id => { timers.delete(id); },
  }, () => {
    calls++;
    return new Promise<FollowFrame>((ok, fail) => { resolve = ok; reject = () => fail(new Error("synthetic")); });
  }, frame => frames.push(frame));
  const run = () => {
    assert.equal(timers.size, 1);
    const [id, callback] = [...timers][0]!;
    timers.delete(id); callback();
  };
  return { controller, timers, frames, run, calls: () => calls,
    reply: async (frame: FollowFrame) => { resolve?.(frame); await Promise.resolve(); },
    fail: async () => { reject?.(); await Promise.resolve(); },
  };
}

test("off, hidden, and drag never schedule a native read", () => {
  const f = fixture();
  f.controller.update(false, true, false);
  f.controller.update(true, false, false);
  f.controller.update(true, true, true);
  assert.equal(f.timers.size, 0); assert.equal(f.calls(), 0);
  f.controller.update(true, true, false);
  assert.equal(f.timers.size, 1);
  f.controller.update(false, true, false);
  assert.equal(f.timers.size, 0); assert.equal(f.calls(), 0);
});

test("in-flight request is not duplicated and hidden results are dropped", async () => {
  const f = fixture();
  f.controller.update(true, true, false); f.run(); assert.equal(f.calls(), 1);
  f.controller.update(true, false, false);
  assert.equal(f.timers.size, 0);
  f.controller.update(true, true, false);
  assert.equal(f.timers.size, 0);
  await f.reply({ state: "move", facing: 1 });
  assert.deepEqual(f.frames, []); assert.equal(f.timers.size, 1);
  f.run(); await f.reply({ state: "move", facing: -1 });
  assert.deepEqual(f.frames, [{ state: "move", facing: -1 }]);
});

test("native stop and transport failure both stop all further sampling", async () => {
  for (const fail of [false, true]) {
    const f = fixture();
    f.controller.update(true, true, false); f.run();
    if (fail) await f.fail(); else await f.reply({ state: "stopped" });
    assert.equal(f.calls(), 1); assert.equal(f.timers.size, 0);
    assert.deepEqual(f.frames, [{ state: "stopped" }]);
  }
});
