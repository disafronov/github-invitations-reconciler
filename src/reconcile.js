"use strict";

// Invitation reconciliation extracted from opencode-reconciler
// poller/github/code.js (main revision
// d491173650c29630604dd858581c392769d27a70, file blob
// 168946a29bdbe2bb5fa12abee972c8cb33f58866). The acceptance policy, state
// shapes, ordering, deduplication, limits and backoff are preserved; the
// MCP/OpenCode plumbing and its run budget are not part of this service.
//
// The policy is data: an invitation is accepted only when its inviter or its
// repository owner is trusted. Everything else stays pending for a human.

// The GET endpoint pages; ask for the maximum and cap the loop so a broken
// pagination can never spin forever.
const INVITATION_PAGE_SIZE = 100;
const MAX_INVITATION_PAGES = 5;
// Preserved default of POLLER_MAX_INVITATION_ACCEPTS. Exactly four
// environment variables are supported, so this is no longer a knob.
const MAX_INVITATION_ACCEPTS = 3;
// A failing acceptance backs off across passes, with a cap so it always
// retries eventually: transient failures are never abandoned permanently.
const INVITATION_BACKOFF_BASE_MS = 5 * 60 * 1000;
const INVITATION_BACKOFF_MAX_MS = 6 * 60 * 60 * 1000;
const INVITATION_MAX_EXPONENT = 10;
// A failure that can never succeed is marked "gone" instead of retried.
const GONE_PATTERN = /404|not found|already accepted|expired/i;
// From this attempt on, a non-terminal failure is reported loudly.
const REPEATED_FAILURE_THRESHOLD = 3;

// Keep stored diagnostics bounded, exactly like the poller state did.
function clip(text, limit) {
  const value = String(text === undefined || text === null ? "" : text);
  return value.length > limit ? value.slice(0, Math.max(0, limit - 3)) + "..." : value;
}

function messageOf(err) {
  return String(err && err.message ? err.message : err);
}

// A short bounded rendering for error messages (never the whole body).
function describe(value, redactText) {
  let text;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value);
  } catch (err) {
    text = String(value);
  }
  text = redactText(String(text === undefined ? "" : text)).replace(/\s+/g, " ").trim();
  return text.length > 200 ? text.slice(0, 197) + "..." : text;
}

// The invitation listing is the GitHub JSON array. The `{ items: [...] }`
// envelope is still accepted, as the MCP adapter could produce it. Any other
// shape is an error, not an empty list.
function invitationItems(value, redactText = String) {
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value.items)) return value.items;
  throw new Error("unexpected invitation response: " + describe(value, redactText));
}

// Case-insensitive membership; empty logins never match.
function trustedLogin(list, login) {
  const value = String(login || "").trim().toLowerCase();
  return (
    !!value &&
    (Array.isArray(list) ? list : []).some((candidate) => String(candidate).trim().toLowerCase() === value)
  );
}

/**
 * Create a reconciler with in-memory tracking carried across passes.
 *
 * There is no persistent storage: a process restart forgets the accepted/gone
 * markers and the backoff timers. GitHub no longer lists accepted invitations,
 * so a forgotten "accepted" marker does not cause a second acceptance.
 *
 * @param {object} options
 * @param {object} options.client client with getAuthenticatedUser,
 *   listInvitations and acceptInvitation
 * @param {string} options.login expected GitHub login of the token
 * @param {string[]} options.allowedLogins trusted inviters and repository owners
 * @param {Function} [options.now] clock in milliseconds (tests inject one)
 * @param {object} [options.log] logger with info, warn and error
 * @param {Function} [options.redact] removes the token from a diagnostic
 * @returns {{pass: Function, snapshot: Function}}
 */
function createReconciler(options) {
  const opts = options || {};
  const client = opts.client;
  const login = String(opts.login || "").trim();
  const allowedLogins = Array.isArray(opts.allowedLogins) ? opts.allowedLogins : [];
  const now = typeof opts.now === "function" ? opts.now : Date.now;
  const log = opts.log || console;
  // Diagnostics can quote an HTTP response; the token is removed before any
  // of them is stored or logged.
  const redactText =
    typeof opts.redact === "function"
      ? opts.redact
      : (text) => String(text === undefined || text === null ? "" : text);
  // Tracking carried from one pass to the next, keyed by invitation id:
  // { attempts, state?: "accepted"|"gone", at?, lastError?, nextAttemptAt? }.
  let tracked = {};

  // One complete pass: verify identity, read the complete pending list, then
  // accept trusted invitations in id order. Never throws; a failed phase keeps
  // the previous tracking and is retried on the next pass.
  async function pass() {
    const outcome = { invitations: tracked, invitationsError: null };

    // Identity first: never accept an invitation on behalf of an unexpected
    // account (a wrong token or a wrong GITHUB_INVITE_LOGIN).
    let identity;
    try {
      identity = await client.getAuthenticatedUser();
    } catch (err) {
      outcome.invitationsError = redactText(messageOf(err));
      log.error("identity check failed: " + outcome.invitationsError);
      return outcome;
    }
    const actualLogin = String((identity && identity.login) || "");
    if (!login || actualLogin.toLowerCase() !== login.toLowerCase()) {
      outcome.invitationsError =
        "token identity " +
        redactText(actualLogin || "<unknown>") +
        " does not match GITHUB_INVITE_LOGIN " +
        (login || "<unset>");
      log.error(outcome.invitationsError);
      return outcome;
    }

    // Read the complete snapshot before mutating anything: accepting while
    // paging would change what the same pass would list afterwards.
    let listed = [];
    try {
      for (let page = 1; page <= MAX_INVITATION_PAGES; page += 1) {
        const pageItems = invitationItems(await client.listInvitations(page, INVITATION_PAGE_SIZE), redactText);
        listed.push(...pageItems);
        // A short page is the last one.
        if (pageItems.length < INVITATION_PAGE_SIZE) break;
      }
    } catch (err) {
      // Keep the previous tracking; the next pass retries.
      outcome.invitationsError = redactText(messageOf(err));
      log.error("list invitations failed: " + outcome.invitationsError);
      return outcome;
    }

    // Snapshot complete: the same invitation can be listed on several pages.
    const byId = {};
    for (const invitation of listed) {
      if (invitation && invitation.id !== undefined && invitation.id !== null) {
        byId[String(invitation.id)] = invitation;
      }
    }
    const next = {};
    const ids = Object.keys(byId).sort((a, b) => Number(a) - Number(b) || a.localeCompare(b));
    let acceptedThisPass = 0;
    for (const id of ids) {
      const before = tracked[id];
      // Accepted or gone: wait until it leaves the listing, then forget it.
      if (before && (before.state === "accepted" || before.state === "gone")) {
        next[id] = before;
        continue;
      }
      const inviter = byId[id].inviter && byId[id].inviter.login;
      const owner =
        byId[id].repository && byId[id].repository.owner && byId[id].repository.owner.login;
      if (!trustedLogin(allowedLogins, inviter) && !trustedLogin(allowedLogins, owner)) {
        // Unknown inviter/owner: left pending for a human.
        next[id] = before || { attempts: 0 };
        continue;
      }
      const attempts = (before && before.attempts) || 0;
      if (!/^\d+$/.test(id)) {
        // An id that is not a number can never be accepted; keep it visible.
        next[id] = before || { attempts: 0, lastError: "invalid invitation id" };
        continue;
      }
      // Exponential backoff across passes, capped: after a burst of failures
      // the invitation is retried later instead of being abandoned forever.
      if (before && before.nextAttemptAt && Date.parse(before.nextAttemptAt) > now()) {
        next[id] = before;
        continue;
      }
      if (acceptedThisPass >= MAX_INVITATION_ACCEPTS) {
        next[id] = before || { attempts: 0 };
        continue;
      }
      acceptedThisPass += 1;
      try {
        // 204 No Content is success; an HTTP error is thrown by the client.
        await client.acceptInvitation(Number(id));
        next[id] = { attempts: attempts + 1, state: "accepted", at: new Date(now()).toISOString() };
        log.info("invitation accepted " + id);
      } catch (err) {
        const message = redactText(messageOf(err));
        log.error("invitation " + id + " failed: " + message);
        // The item is retried with backoff, so a single failure is normal; a
        // repeated one is reported once per message.
        if (attempts + 1 >= REPEATED_FAILURE_THRESHOLD && !GONE_PATTERN.test(message)) {
          log.error("accept invitation " + id + " keeps failing: " + clip(message, 240));
        }
        if (GONE_PATTERN.test(message)) {
          // Expired, revoked or accepted elsewhere: never retried.
          next[id] = { attempts: attempts + 1, state: "gone", lastError: clip(message, 300) };
        } else {
          const delay = Math.min(
            INVITATION_BACKOFF_MAX_MS,
            INVITATION_BACKOFF_BASE_MS * Math.pow(2, Math.min(attempts, INVITATION_MAX_EXPONENT))
          );
          next[id] = {
            attempts: attempts + 1,
            lastError: clip(message, 300),
            nextAttemptAt: new Date(now() + delay).toISOString()
          };
        }
      }
    }
    tracked = next;
    outcome.invitations = tracked;
    return outcome;
  }

  // The current tracking (for diagnostics and tests).
  function snapshot() {
    return tracked;
  }

  return { pass, snapshot };
}

module.exports = {
  createReconciler,
  trustedLogin,
  invitationItems,
  INVITATION_PAGE_SIZE,
  MAX_INVITATION_PAGES,
  MAX_INVITATION_ACCEPTS,
  INVITATION_BACKOFF_BASE_MS,
  INVITATION_BACKOFF_MAX_MS
};
