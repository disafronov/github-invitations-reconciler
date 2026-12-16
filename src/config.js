"use strict";

// The whole deployment interface of the service: exactly four variables.
// There is no configuration file and no other knob.
const DEFAULT_INTERVAL_SECONDS = 60;

/**
 * Parse the four deployment variables.
 *
 * GITHUB_INVITE_ALLOWED_LOGINS is a comma-separated trust list. Elements are
 * trimmed and empty elements are dropped; an empty list trusts nobody.
 * The token is only stripped of surrounding whitespace and is never logged.
 *
 * @param {Record<string, string|undefined>} env environment source
 * @returns {{token: string, login: string, allowedLogins: string[],
 *            intervalSeconds: number, errors: string[]}}
 */
function loadConfig(env) {
  const source = env || {};
  const token = String(source.GITHUB_INVITE_TOKEN || "").trim();
  const login = String(source.GITHUB_INVITE_LOGIN || "").trim();
  const allowedLogins = String(source.GITHUB_INVITE_ALLOWED_LOGINS || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const rawInterval = source.GITHUB_INVITE_INTERVAL;
  const intervalSeconds =
    rawInterval === undefined || String(rawInterval).trim() === ""
      ? DEFAULT_INTERVAL_SECONDS
      : Number(String(rawInterval).trim());
  const errors = [];
  if (!token) errors.push("GITHUB_INVITE_TOKEN is required");
  if (!login) errors.push("GITHUB_INVITE_LOGIN is required");
  if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) {
    errors.push("GITHUB_INVITE_INTERVAL must be a positive number of seconds");
  }
  return { token, login, allowedLogins, intervalSeconds, errors };
}

module.exports = { loadConfig, DEFAULT_INTERVAL_SECONDS };
