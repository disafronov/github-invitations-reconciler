"use strict";

/**
 * Periodic execution of one pass.
 *
 * The first pass starts immediately. Later passes start on the fixed interval
 * ticks; a tick that finds the previous pass still running is skipped, so
 * passes never overlap. A failing pass is logged and does not stop the loop.
 *
 * @param {object} options
 * @param {Function} options.pass async function performing one pass
 * @param {number} options.intervalMs delay between pass starts
 * @param {object} [options.log] logger with warn and error
 * @param {object} [options.timers] setInterval/clearInterval implementation
 * @returns {{start: Function, stop: Function, runPass: Function}}
 */
function createService(options) {
  const opts = options || {};
  const pass = opts.pass;
  const intervalMs = opts.intervalMs;
  const log = opts.log || console;
  const timers = opts.timers || { setInterval, clearInterval };
  let timer = null;
  let inFlight = null;
  let started = false;
  let stopped = false;

  // Start one pass unless one is already running. Returns the in-flight
  // promise, or undefined when the tick was skipped.
  function runPass() {
    if (stopped) return undefined;
    if (inFlight) {
      log.warn("previous pass is still running; skipping this interval");
      return undefined;
    }
    inFlight = (async () => {
      try {
        await pass();
      } catch (err) {
        // A pass is already defensive, but a programming error must not kill
        // the periodic loop either.
        log.error("pass failed: " + String(err && err.message ? err.message : err));
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }

  function start() {
    if (started || stopped) return;
    started = true;
    runPass(); // first pass immediately
    timer = timers.setInterval(runPass, intervalMs);
  }

  // Stop scheduling and wait for the pass that is still running, if any.
  async function stop() {
    stopped = true;
    if (timer !== null) {
      timers.clearInterval(timer);
      timer = null;
    }
    if (inFlight) await inFlight;
  }

  return { start, stop, runPass };
}

module.exports = { createService };
