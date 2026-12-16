"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { createService } = require("../src/service");
const { fakeTimers } = require("./helpers");

const silent = { warn: () => {}, error: () => {} };

// Let the pass promises settle between timer ticks.
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

test("the first pass starts immediately and later passes follow the interval", async () => {
  const timers = fakeTimers();
  let passes = 0;
  const service = createService({
    pass: async () => {
      passes += 1;
    },
    intervalMs: 1000,
    timers,
    log: silent
  });
  service.start();
  assert.equal(passes, 1);
  assert.equal(timers.interval().ms, 1000);
  await flush();
  timers.tick();
  assert.equal(passes, 2);
  await service.stop();
});

test("passes never overlap", async () => {
  const timers = fakeTimers();
  let calls = 0;
  let release = null;
  const service = createService({
    pass: () => {
      calls += 1;
      return new Promise((resolve) => {
        release = resolve;
      });
    },
    intervalMs: 1000,
    timers,
    log: silent
  });
  service.start();
  assert.equal(calls, 1);
  // The first pass is still running: the tick is skipped.
  timers.tick();
  assert.equal(calls, 1);
  release();
  await flush();
  timers.tick();
  assert.equal(calls, 2);
  release();
  await service.stop();
});

test("a failing pass does not stop the loop", async () => {
  const timers = fakeTimers();
  const errors = [];
  let calls = 0;
  const service = createService({
    pass: async () => {
      calls += 1;
      if (calls === 1) throw new Error("boom");
    },
    intervalMs: 1000,
    timers,
    log: { warn: () => {}, error: (message) => errors.push(message) }
  });
  service.start();
  await flush();
  assert.match(errors[0], /boom/);
  timers.tick();
  assert.equal(calls, 2);
  await service.stop();
});

test("stop clears the interval and waits for the running pass", async () => {
  const timers = fakeTimers();
  let calls = 0;
  let release = null;
  const service = createService({
    pass: () => {
      calls += 1;
      return new Promise((resolve) => {
        release = resolve;
      });
    },
    intervalMs: 1000,
    timers,
    log: silent
  });
  service.start();
  const stopped = service.stop();
  assert.equal(timers.interval(), null);
  release();
  await stopped;
  timers.tick();
  assert.equal(calls, 1);
});
