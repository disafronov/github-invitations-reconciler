"use strict";

// Ported from opencode-reconciler test/poller.test.js (invitation cases) and
// poller-harness.js (invitation scenarios). The transport is now HTTP: the
// real client runs against a fake GitHub fetch, so status codes, pagination
// parameters and the 204 acceptance are exercised exactly as in production.

const assert = require("node:assert/strict");
const test = require("node:test");

const { createClient, redact } = require("../src/github");
const {
  createReconciler,
  invitationItems,
  INVITATION_BACKOFF_BASE_MS,
  INVITATION_BACKOFF_MAX_MS
} = require("../src/reconcile");
const { fakeGitHub } = require("./helpers");

// A GitHub invitation as the REST API returns it.
function invitation(id, options) {
  const opts = options || {};
  return {
    id,
    inviter: { login: opts.inviter || "stranger" },
    repository: {
      full_name: (opts.owner || "stranger") + "/repo",
      owner: { login: opts.owner || "stranger" }
    }
  };
}

const TRUSTED = { inviter: "disafronov", owner: "disafronov" };

// Wire the real HTTP client to the fake transport and the reconciler on top.
function setup(options) {
  const opts = options || {};
  const transport = fakeGitHub(opts);
  const client = createClient({ token: opts.token || "test-token", fetch: transport.fetch });
  const logs = [];
  const log = {
    info: (message) => logs.push({ level: "info", message }),
    warn: (message) => logs.push({ level: "warn", message }),
    error: (message) => logs.push({ level: "error", message })
  };
  const clock = { time: 0 };
  const reconciler = createReconciler({
    client,
    login: opts.expectedLogin || "bot",
    allowedLogins: opts.allowedLogins || ["disafronov"],
    log,
    now: () => clock.time,
    redact: opts.redact
  });
  return { transport, reconciler, logs, clock };
}

function patchCount(transport) {
  return transport.calls.filter((call) => call.method === "PATCH").length;
}

test("a trusted invitation is accepted and an unknown one stays pending", async () => {
  const fixture = {
    invitations: [[invitation(2), invitation(1, TRUSTED)]]
  };
  const s = setup(fixture);
  const first = await s.reconciler.pass();
  assert.deepEqual(s.transport.accepted, [1]);
  assert.equal(first.invitations["1"].state, "accepted");
  assert.equal(first.invitations["2"].state, undefined);
  assert.equal(first.invitations["2"].attempts, 0);
  // A second pass must not accept the same invitation again.
  await s.reconciler.pass();
  assert.deepEqual(s.transport.accepted, [1]);
});

test("an invitation to a trusted owner's repository is accepted", async () => {
  const s = setup({ invitations: [invitation(3, { inviter: "collaborator", owner: "disafronov" })] });
  const result = await s.reconciler.pass();
  assert.deepEqual(s.transport.accepted, [3]);
  assert.equal(result.invitations["3"].state, "accepted");
});

test("matching is case-insensitive and allowlist elements are trimmed", async () => {
  const s = setup({
    allowedLogins: [" DISAFRONOV "],
    invitations: [
      invitation(4, { inviter: "disafronov", owner: "stranger" }),
      invitation(5, { inviter: "stranger", owner: "DisAfronov" })
    ]
  });
  await s.reconciler.pass();
  assert.deepEqual(s.transport.accepted, [4, 5]);
});

test("an empty allowlist never authorizes anything", async () => {
  const s = setup({ allowedLogins: [], invitations: [invitation(1, TRUSTED)] });
  const result = await s.reconciler.pass();
  assert.deepEqual(s.transport.accepted, []);
  assert.equal(result.invitations["1"].attempts, 0);
});

test("all invitation pages are listed before the first acceptance", async () => {
  const firstPage = Array.from({ length: 100 }, (_, index) => invitation(100 + index));
  const s = setup({
    invitations: [firstPage, [invitation(200, TRUSTED)]]
  });
  await s.reconciler.pass();
  const pages = s.transport.calls
    .filter((call) => call.path === "/user/repository_invitations")
    .map((call) => call.page);
  assert.deepEqual(pages, ["1", "2"]);
  assert.ok(
    s.transport.calls.every(
      (call) => call.path !== "/user/repository_invitations" || call.perPage === "100"
    )
  );
  const firstAccept = s.transport.calls.findIndex((call) => call.method === "PATCH");
  const lastList = s.transport.calls.map((call) => call.path).lastIndexOf("/user/repository_invitations");
  assert.ok(firstAccept > lastList, "the listing must finish before the first accept");
  assert.deepEqual(s.transport.accepted, [200]);
});

test("an invitation listed on two pages is accepted once", async () => {
  const firstPage = Array.from({ length: 99 }, (_, index) => invitation(300 + index));
  firstPage.push(invitation(5, TRUSTED));
  const s = setup({ invitations: [firstPage, [invitation(5, TRUSTED)]] });
  await s.reconciler.pass();
  assert.deepEqual(s.transport.accepted, [5]);
});

test("the listing stops at the page cap", async () => {
  const pages = Array.from({ length: 6 }, (_, page) =>
    Array.from({ length: 100 }, (_, index) => invitation(page * 1000 + index))
  );
  const s = setup({ invitations: pages });
  await s.reconciler.pass();
  const listed = s.transport.calls.filter((call) => call.path === "/user/repository_invitations");
  assert.deepEqual(listed.map((call) => call.page), ["1", "2", "3", "4", "5"]);
  assert.equal(patchCount(s.transport), 0);
});

test("invitations are accepted in id order", async () => {
  const s = setup({ invitations: [invitation(10, TRUSTED), invitation(2, TRUSTED)] });
  await s.reconciler.pass();
  assert.deepEqual(s.transport.accepted, [2, 10]);
});

test("at most three invitations are accepted per pass", async () => {
  const s = setup({
    invitations: [invitation(1, TRUSTED), invitation(2, TRUSTED), invitation(3, TRUSTED), invitation(4, TRUSTED)]
  });
  const first = await s.reconciler.pass();
  assert.deepEqual(s.transport.accepted, [1, 2, 3]);
  assert.equal(first.invitations["4"].state, undefined);
  await s.reconciler.pass();
  assert.deepEqual(s.transport.accepted, [1, 2, 3, 4]);
});

test("an unavailable invitation backend keeps the previous tracking", async () => {
  const options = { invitations: [invitation(9)] };
  const s = setup(options);
  await s.reconciler.pass();
  options.listError = "backend unavailable";
  const result = await s.reconciler.pass();
  assert.match(result.invitationsError, /backend unavailable/);
  assert.equal(result.invitations["9"].attempts, 0);
});

test("an unexpected invitation shape fails observably without losing state", async () => {
  const options = { invitations: [invitation(9)] };
  const s = setup(options);
  await s.reconciler.pass();
  options.listOddShape = true;
  const result = await s.reconciler.pass();
  assert.match(result.invitationsError, /unexpected invitation response/);
  assert.equal(result.invitations["9"].attempts, 0);
});

test("an HTTP error status is recorded, not read as an empty list", async () => {
  const s = setup({ invitations: [], listStatus: 500 });
  const result = await s.reconciler.pass();
  assert.match(result.invitationsError, /500/);
});

test("an acceptance HTTP error is not a success", async () => {
  const s = setup({
    invitations: [invitation(8, TRUSTED)],
    acceptFailures: { 8: "server exploded" }
  });
  const result = await s.reconciler.pass();
  assert.equal(result.invitations["8"].state, undefined);
  assert.equal(result.invitations["8"].attempts, 1);
  assert.match(result.invitations["8"].lastError, /500/);
  assert.match(result.invitations["8"].lastError, /server exploded/);
  assert.deepEqual(s.transport.accepted, []);
});

test("an expired or already accepted invitation is not retried", async () => {
  const s = setup({
    invitations: [invitation(6, TRUSTED)],
    acceptFailures: { 6: "404" }
  });
  const first = await s.reconciler.pass();
  assert.equal(first.invitations["6"].state, "gone");
  await s.reconciler.pass();
  assert.equal(patchCount(s.transport), 1);
});

test("a failed acceptance backs off instead of retrying every pass", async () => {
  const options = {
    invitations: [invitation(7, TRUSTED)],
    acceptFailures: { 7: "hiccup" }
  };
  const s = setup(options);
  const first = await s.reconciler.pass();
  assert.equal(first.invitations["7"].attempts, 1);
  assert.ok(first.invitations["7"].nextAttemptAt);
  assert.equal(patchCount(s.transport), 1);
  // The next pass is still inside the backoff window: no retry.
  await s.reconciler.pass();
  assert.equal(patchCount(s.transport), 1);
  // Once the window elapsed the invitation is retried and can be accepted.
  options.acceptFailures = {};
  s.clock.time += INVITATION_BACKOFF_BASE_MS + 1;
  const third = await s.reconciler.pass();
  assert.equal(third.invitations["7"].state, "accepted");
});

test("a trusted invitation recovers after more than ten failures", async () => {
  const options = {
    invitations: [invitation(7, TRUSTED)],
    acceptFailures: { 7: "hiccup" }
  };
  const s = setup(options);
  for (let attempt = 0; attempt < 12; attempt += 1) {
    await s.reconciler.pass();
    const nextAttemptAt = s.reconciler.snapshot()["7"].nextAttemptAt;
    assert.ok(Date.parse(nextAttemptAt) - s.clock.time <= INVITATION_BACKOFF_MAX_MS);
    // Past the capped backoff of every attempt.
    s.clock.time += INVITATION_BACKOFF_MAX_MS + 1;
  }
  assert.equal(s.reconciler.snapshot()["7"].attempts, 12);
  options.acceptFailures = {};
  const result = await s.reconciler.pass();
  assert.equal(result.invitations["7"].state, "accepted");
});

test("an invalid invitation id is never accepted", async () => {
  const s = setup({
    invitations: [{ id: "abc", inviter: { login: "disafronov" }, repository: { owner: { login: "disafronov" } } }]
  });
  const result = await s.reconciler.pass();
  assert.equal(result.invitations["abc"].lastError, "invalid invitation id");
  assert.equal(patchCount(s.transport), 0);
});

test("an accepted invitation that leaves the listing is forgotten", async () => {
  const options = { invitations: [invitation(1, TRUSTED)] };
  const s = setup(options);
  await s.reconciler.pass();
  options.invitations = [];
  const result = await s.reconciler.pass();
  assert.deepEqual(result.invitations, {});
});

test("the token identity is checked before anything is listed", async () => {
  const s = setup({ invitations: [] });
  await s.reconciler.pass();
  assert.equal(s.transport.calls[0].path, "/user");
  assert.equal(s.transport.calls[0].authorization, "Bearer test-token");
});

test("a token with the wrong identity accepts nothing", async () => {
  const s = setup({
    login: "someone-else",
    invitations: [invitation(1, TRUSTED)]
  });
  const result = await s.reconciler.pass();
  assert.match(result.invitationsError, /does not match/);
  assert.deepEqual(s.transport.accepted, []);
  assert.equal(
    s.transport.calls.filter((call) => call.path === "/user/repository_invitations").length,
    0
  );
});

test("a failing identity check accepts nothing and keeps the service alive", async () => {
  const s = setup({ userError: "network down", invitations: [invitation(1, TRUSTED)] });
  const result = await s.reconciler.pass();
  assert.match(result.invitationsError, /network down/);
  assert.deepEqual(s.transport.accepted, []);
});

test("the identity comparison ignores login case", async () => {
  const s = setup({
    login: "BOT",
    expectedLogin: "bot",
    invitations: [invitation(1, TRUSTED)]
  });
  const result = await s.reconciler.pass();
  assert.equal(result.invitationsError, null);
  assert.deepEqual(s.transport.accepted, [1]);
});

test("credentials are never logged", async () => {
  const token = "ghp_secretvalue1234567890";
  const s = setup({ token, invitations: [], listError: "boom" });
  const result = await s.reconciler.pass();
  for (const entry of s.logs) assert.ok(!entry.message.includes(token), entry.message);
  assert.ok(!result.invitationsError.includes(token));
});

test("a token echoed in the identity response is redacted", async () => {
  const token = "secret-token-value";
  const s = setup({
    token,
    login: token,
    expectedLogin: "bot",
    redact: (text) => redact(text, token)
  });
  const result = await s.reconciler.pass();
  assert.ok(!result.invitationsError.includes(token));
  assert.match(result.invitationsError, /<redacted>/);
});

test("a token echoed in an odd listing response is redacted", async () => {
  const token = "secret-token-value";
  const s = setup({
    token,
    listOddShape: { unexpected: token },
    redact: (text) => redact(text, token)
  });
  const result = await s.reconciler.pass();
  assert.match(result.invitationsError, /unexpected invitation response/);
  assert.ok(!result.invitationsError.includes(token));
});

test("the invitation payload accepts the array and the items envelope", () => {
  assert.deepEqual(invitationItems([{ id: 1 }]), [{ id: 1 }]);
  assert.deepEqual(invitationItems({ items: [{ id: 2 }] }), [{ id: 2 }]);
  assert.throws(() => invitationItems({ unexpected: true }), /unexpected invitation response/);
});

test("an unexpected listing redacts a token before truncating its diagnostic", async () => {
  const token = "secret-token-value";
  const s = setup({
    token,
    listOddShape: { unexpected: "x".repeat(178) + token + "y".repeat(50) },
    redact: (text) => redact(text, token)
  });
  const result = await s.reconciler.pass();
  assert.match(result.invitationsError, /unexpected invitation response/);
  assert.ok(!result.invitationsError.includes("secret"), result.invitationsError);
  for (const entry of s.logs) assert.ok(!entry.message.includes("secret"), entry.message);
});
