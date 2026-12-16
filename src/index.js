"use strict";

const { loadConfig } = require("./config");
const { createClient, redact } = require("./github");
const { createReconciler } = require("./reconcile");
const { createService } = require("./service");

// Wire the service together and run it. Configuration errors are reported by
// variable name only - the token value is never printed.
function main() {
  const config = loadConfig(process.env);
  if (config.errors.length > 0) {
    for (const error of config.errors) console.error("configuration: " + error);
    process.exitCode = 1;
    return null;
  }
  const client = createClient({ token: config.token });
  const reconciler = createReconciler({
    client,
    login: config.login,
    allowedLogins: config.allowedLogins,
    log: console,
    // Every diagnostic derived from a response is stripped of the token.
    redact: (text) => redact(text, config.token)
  });
  const service = createService({
    pass: () => reconciler.pass(),
    intervalMs: config.intervalSeconds * 1000,
    log: console
  });
  const shutdown = () => {
    // Stop scheduling, let an in-flight pass finish, then exit.
    service.stop().then(
      () => process.exit(0),
      () => process.exit(1)
    );
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  console.log(
    "starting: login=" +
      config.login +
      " interval=" +
      config.intervalSeconds +
      "s trusted=" +
      config.allowedLogins.length
  );
  service.start();
  return service;
}

if (require.main === module) main();

module.exports = { main };
