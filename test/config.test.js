"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { loadConfig, DEFAULT_INTERVAL_SECONDS } = require("../src/config");

const BASE = {
  GITHUB_INVITE_TOKEN: "token",
  GITHUB_INVITE_LOGIN: "bot",
  GITHUB_INVITE_ALLOWED_LOGINS: "disafronov"
};

test("the interval defaults to sixty seconds", () => {
  const config = loadConfig(BASE);
  assert.deepEqual(config.errors, []);
  assert.equal(config.intervalSeconds, DEFAULT_INTERVAL_SECONDS);
  assert.equal(DEFAULT_INTERVAL_SECONDS, 60);
});

test("a blank interval also means the default", () => {
  assert.equal(loadConfig({ ...BASE, GITHUB_INVITE_INTERVAL: "  " }).intervalSeconds, 60);
});

test("the interval is read in seconds", () => {
  assert.equal(loadConfig({ ...BASE, GITHUB_INVITE_INTERVAL: "5" }).intervalSeconds, 5);
});

test("the allowlist is split, trimmed and stripped of empty elements", () => {
  const config = loadConfig({ ...BASE, GITHUB_INVITE_ALLOWED_LOGINS: " disafronov ,, Other , " });
  assert.deepEqual(config.allowedLogins, ["disafronov", "Other"]);
});

test("an empty allowlist is valid and trusts nobody", () => {
  const config = loadConfig({ ...BASE, GITHUB_INVITE_ALLOWED_LOGINS: "" });
  assert.deepEqual(config.errors, []);
  assert.deepEqual(config.allowedLogins, []);
});

test("the token and login are required", () => {
  const config = loadConfig({ GITHUB_INVITE_ALLOWED_LOGINS: "" });
  assert.equal(config.errors.length, 2);
  assert.match(config.errors.join("\n"), /GITHUB_INVITE_TOKEN is required/);
  assert.match(config.errors.join("\n"), /GITHUB_INVITE_LOGIN is required/);
});

test("an invalid interval is rejected", () => {
  for (const value of ["0", "-1", "abc", "Infinity"]) {
    const config = loadConfig({ ...BASE, GITHUB_INVITE_INTERVAL: value });
    assert.match(config.errors.join("\n"), /GITHUB_INVITE_INTERVAL/, value);
  }
});

test("configuration errors name variables only, never the token value", () => {
  const config = loadConfig({ GITHUB_INVITE_TOKEN: "super-secret-value", GITHUB_INVITE_INTERVAL: "x" });
  assert.ok(config.errors.length > 0);
  assert.ok(config.errors.every((error) => !error.includes("super-secret-value")));
});
