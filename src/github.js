"use strict";

// Minimal GitHub REST client built on the Node.js native fetch.
// Only the three operations the reconciler needs are implemented:
//   GET   /user
//   GET   /user/repository_invitations
//   PATCH /user/repository_invitations/{invitation_id}
const API_BASE_URL = "https://api.github.com";
const API_VERSION = "2022-11-28";
const USER_AGENT = "github-invitations-reconciler";
// Every request, including reading its response body, is bounded: a stalled
// connection can never block the next pass or a shutdown forever.
const REQUEST_TIMEOUT_MS = 30 * 1000;
// A diagnostic never carries a whole error page.
const ERROR_BODY_LIMIT = 200;

// Keep a diagnostic short.
function clip(text, limit) {
  const value = String(text === undefined || text === null ? "" : text);
  return value.length > limit ? value.slice(0, Math.max(0, limit - 3)) + "..." : value;
}

// Remove the configured token from a diagnostic. Applied before truncation,
// so a token near the truncation boundary can never survive as a fragment.
function redact(text, token) {
  const value = String(text === undefined || text === null ? "" : text);
  const secret = String(token || "");
  if (!secret) return value;
  return value.split(secret).join("<redacted>");
}

// The useful part of an error body: the GitHub JSON `message` when present,
// otherwise a bounded, whitespace-collapsed rendering of the raw body. The
// token is redacted first: a server may echo it in the body.
function errorSnippet(body, token) {
  const text = redact(String(body || "").replace(/\s+/g, " ").trim(), token);
  if (!text) return "";
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.message === "string") return clip(parsed.message, ERROR_BODY_LIMIT);
  } catch (err) {
    // Not JSON: fall through to the raw text.
  }
  return clip(text, ERROR_BODY_LIMIT);
}

/**
 * Create the GitHub client.
 *
 * @param {object} options
 * @param {string} options.token GitHub token; sent only in the request header
 * @param {Function} [options.fetch] fetch implementation (tests inject one)
 * @param {string} [options.baseUrl] API base URL (tests use a local server)
 * @param {number} [options.timeoutMs] request timeout (tests shorten it)
 * @returns {{getAuthenticatedUser: Function, listInvitations: Function,
 *            acceptInvitation: Function}}
 */
function createClient(options) {
  const opts = options || {};
  const token = String(opts.token || "");
  const fetchImpl = opts.fetch || fetch;
  const baseUrl = String(opts.baseUrl || API_BASE_URL).replace(/\/+$/, "");
  const timeoutMs =
    Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : REQUEST_TIMEOUT_MS;

  // One request. The timeout covers the headers and the response body; every
  // diagnostic is redacted of the token before it is truncated.
  async function request(method, path, query) {
    const url = new URL(baseUrl + path);
    for (const [key, value] of Object.entries(query || {})) {
      url.searchParams.set(key, String(value));
    }
    const label = method + " " + path;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const timeoutError = () => new Error(label + " timed out after " + timeoutMs + "ms");
    try {
      let response;
      try {
        response = await fetchImpl(url, {
          method,
          signal: controller.signal,
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: "Bearer " + token,
            "User-Agent": USER_AGENT,
            "X-GitHub-Api-Version": API_VERSION
          }
        });
      } catch (err) {
        if (controller.signal.aborted) throw timeoutError();
        const message = redact(err && err.message ? err.message : String(err), token);
        throw new Error(label + " failed: " + clip(message, ERROR_BODY_LIMIT));
      }
      if (!response.ok) {
        let body = "";
        try {
          body = await response.text();
        } catch (err) {
          if (controller.signal.aborted) throw timeoutError();
          body = "";
        }
        const snippet = errorSnippet(body, token);
        throw new Error(
          "GitHub API " + label + " returned " + response.status + (snippet ? ": " + snippet : "")
        );
      }
      // 204 No Content (the invitation acceptance) has no body.
      if (response.status === 204) return null;
      let text;
      try {
        text = await response.text();
      } catch (err) {
        if (controller.signal.aborted) throw timeoutError();
        const message = redact(err && err.message ? err.message : String(err), token);
        throw new Error(label + " failed while reading the response: " + clip(message, ERROR_BODY_LIMIT));
      }
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch (err) {
        return text;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  // The authenticated account. The caller compares its login with the
  // expected one before accepting anything.
  async function getAuthenticatedUser() {
    const user = await request("GET", "/user");
    if (!user || typeof user !== "object" || typeof user.login !== "string" || !user.login) {
      const rendered = redact(JSON.stringify(user), token);
      throw new Error("unexpected /user response: " + clip(rendered, ERROR_BODY_LIMIT));
    }
    return user;
  }

  // One page of pending repository invitations.
  async function listInvitations(page, perPage) {
    return request("GET", "/user/repository_invitations", { page, per_page: perPage });
  }

  // Accept one invitation. GitHub answers 204 No Content on success, which
  // the request turns into null.
  function acceptInvitation(invitationId) {
    return request("PATCH", "/user/repository_invitations/" + encodeURIComponent(String(invitationId)));
  }

  return { getAuthenticatedUser, listInvitations, acceptInvitation };
}

module.exports = { createClient, API_BASE_URL, redact };
