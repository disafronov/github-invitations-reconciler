"use strict";

// Minimal GitHub REST client built on the Node.js native fetch.
// Only the three operations the reconciler needs are implemented:
//   GET   /user
//   GET   /user/repository_invitations
//   PATCH /user/repository_invitations/{invitation_id}
const API_BASE_URL = "https://api.github.com";
const API_VERSION = "2022-11-28";
const USER_AGENT = "github-invitations-reconciler";
// A diagnostic never carries a whole error page.
const ERROR_BODY_LIMIT = 200;

// Keep a diagnostic short.
function clip(text, limit) {
  const value = String(text === undefined || text === null ? "" : text);
  return value.length > limit ? value.slice(0, Math.max(0, limit - 3)) + "..." : value;
}

// The useful part of an error body: the GitHub JSON `message` when present,
// otherwise a bounded, whitespace-collapsed rendering of the raw body.
function errorSnippet(body) {
  const text = String(body || "").replace(/\s+/g, " ").trim();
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
 * @returns {{getAuthenticatedUser: Function, listInvitations: Function,
 *            acceptInvitation: Function}}
 */
function createClient(options) {
  const opts = options || {};
  const token = String(opts.token || "");
  const fetchImpl = opts.fetch || fetch;
  const baseUrl = String(opts.baseUrl || API_BASE_URL).replace(/\/+$/, "");

  // One request. Never includes the token in a thrown message.
  async function request(method, path, query) {
    const url = new URL(baseUrl + path);
    for (const [key, value] of Object.entries(query || {})) {
      url.searchParams.set(key, String(value));
    }
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: "Bearer " + token,
          "User-Agent": USER_AGENT,
          "X-GitHub-Api-Version": API_VERSION
        }
      });
    } catch (err) {
      // A network failure has no response; its message never contains the
      // authorization header.
      const message = err && err.message ? err.message : String(err);
      throw new Error(method + " " + path + " failed: " + clip(message, ERROR_BODY_LIMIT));
    }
    if (!response.ok) {
      let body = "";
      try {
        body = await response.text();
      } catch (err) {
        body = "";
      }
      const snippet = errorSnippet(body);
      throw new Error(
        "GitHub API " + method + " " + path + " returned " + response.status + (snippet ? ": " + snippet : "")
      );
    }
    // 204 No Content (the invitation acceptance) has no body.
    if (response.status === 204) return null;
    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (err) {
      return text;
    }
  }

  // The authenticated account. The caller compares its login with the
  // expected one before accepting anything.
  async function getAuthenticatedUser() {
    const user = await request("GET", "/user");
    if (!user || typeof user !== "object" || typeof user.login !== "string" || !user.login) {
      throw new Error("unexpected /user response: " + clip(JSON.stringify(user), ERROR_BODY_LIMIT));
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

module.exports = { createClient, API_BASE_URL };
