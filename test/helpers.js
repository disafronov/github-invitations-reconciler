"use strict";

// Shared test doubles: a fake GitHub HTTP transport and a fake timer.
// The reconciler tests drive the real HTTP client against this transport, so
// the ported poller assertions run through the same HTTP-shaped boundary the
// production service uses.

// Minimal stand-in for the subset of the Fetch Response the client reads.
function jsonResponse(payload, status) {
  const body = JSON.stringify(payload);
  const code = status || 200;
  return { ok: code >= 200 && code < 300, status: code, text: async () => body };
}

function emptyResponse(status) {
  return { ok: status >= 200 && status < 300, status, text: async () => "" };
}

/**
 * Fake GitHub HTTP transport.
 *
 * options:
 * - invitations: flat array or array of pages
 * - login: login returned by GET /user (default "bot")
 * - userError / userStatus: GET /user network failure / HTTP error
 * - listError / listStatus / listOddShape: invitation listing failures
 * - acceptFailures: { <invitation id>: "404" | <error message> }
 */
function fakeGitHub(options) {
  const opts = options || {};
  const calls = [];
  const accepted = [];
  const fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = (init && init.method) || "GET";
    const headers = (init && init.headers) || {};
    calls.push({
      method,
      path: url.pathname,
      page: url.searchParams.get("page"),
      perPage: url.searchParams.get("per_page"),
      authorization: headers.Authorization
    });
    if (url.pathname === "/user") {
      if (opts.userError) throw new Error(opts.userError);
      if (opts.userStatus) return jsonResponse({ message: "Bad credentials" }, opts.userStatus);
      return jsonResponse({ login: opts.login || "bot" });
    }
    if (url.pathname === "/user/repository_invitations" && method === "GET") {
      if (opts.listError) throw new Error(opts.listError);
      if (opts.listStatus) return jsonResponse({ message: "listing failed" }, opts.listStatus);
      if (opts.listOddShape) {
        return jsonResponse(opts.listOddShape === true ? { unexpected: true } : opts.listOddShape);
      }
      const pages = opts.invitations || [];
      const page = Number(url.searchParams.get("page") || 1);
      const items =
        Array.isArray(pages) && pages.every((entry) => Array.isArray(entry))
          ? pages[page - 1] || []
          : pages;
      return jsonResponse(items);
    }
    const match = /^\/user\/repository_invitations\/(\d+)$/.exec(url.pathname);
    if (match && method === "PATCH") {
      const id = Number(match[1]);
      const failure = (opts.acceptFailures || {})[id];
      if (failure === "404") return jsonResponse({ message: "Not Found" }, 404);
      if (failure) return jsonResponse({ message: String(failure) }, 500);
      accepted.push(id);
      // HTTP 204 No Content, as GitHub answers an acceptance.
      return emptyResponse(204);
    }
    return jsonResponse({ message: "unexpected request " + method + " " + url.pathname }, 500);
  };
  return { fetch, calls, accepted };
}

// A manual timer: the test decides when an interval tick runs.
function fakeTimers() {
  let interval = null;
  let nextId = 1;
  return {
    setInterval(fn, ms) {
      interval = { fn, ms, id: nextId++ };
      return interval.id;
    },
    clearInterval(id) {
      if (interval && interval.id === id) interval = null;
    },
    tick() {
      if (interval) interval.fn();
    },
    interval() {
      return interval;
    }
  };
}

module.exports = { fakeGitHub, fakeTimers, jsonResponse, emptyResponse };
