# github-invitations-reconciler

Standalone Node.js service that accepts trusted GitHub repository invitations
for one account.

It is extracted from the repository-invitation phase of the GitHub poller in
[opencode-reconciler](https://github.com/disafronov/opencode-reconciler). The
acceptance policy, pagination, deduplication, ordering, acceptance limit,
tracking shapes and retry/backoff are preserved; the MCP/OpenCode plumbing is
replaced by plain HTTP and a periodic loop.

## Behavior

Each pass:

1. Calls `GET /user` and compares the token's login with `GITHUB_INVITE_LOGIN`
   (case-insensitive). On a mismatch or an API failure nothing is listed or
   accepted; the error is logged and the next pass retries.
2. Reads the complete pending list with `GET /user/repository_invitations`,
   page by page (`per_page=100`, at most 5 pages). A listing error keeps the
   previous tracking and the pass ends; an incomplete snapshot is never acted
   on.
3. Deduplicates the snapshot by invitation id and processes ids in ascending
   numeric order.
4. Accepts an invitation with `PATCH /user/repository_invitations/{id}` only if
   its inviter **or** its repository owner is in
   `GITHUB_INVITE_ALLOWED_LOGINS`. Matching is case-insensitive and list
   elements are trimmed. An empty list trusts nobody. Everything else stays
   pending for a human.

Limits and retries:

- At most **3** invitations are accepted per pass; the rest are handled by the
  next pass.
- A failed acceptance is retried with exponential backoff: 5 minutes base,
  doubled per attempt (capped at 2^10), at most 6 hours. It is never abandoned
  permanently.
- `404`, `not found`, `already accepted` and `expired` mark the invitation as
  `gone` instead of retrying it.
- An invitation already marked `accepted` or `gone` is not called again while
  it remains listed.
- A successful `PATCH` answers `204 No Content`; that is a success. Any non-2xx
  status is an error, and an error is never read as an empty list.
- Every HTTP request has a bounded timeout (30 seconds, an internal constant)
  that covers the response body as well as the headers. A stalled request
  fails the pass instead of blocking later passes or shutdown.

## Configuration

Exactly four environment variables; there is no configuration file and no
other knob.

| Variable | Required | Meaning |
| --- | --- | --- |
| `GITHUB_INVITE_TOKEN` | yes | GitHub token of the account. Sent only in the `Authorization` header, never logged. |
| `GITHUB_INVITE_LOGIN` | yes | Expected login of that token; verified against `GET /user`. |
| `GITHUB_INVITE_ALLOWED_LOGINS` | no | Comma-separated trusted logins (inviters and repository owners). Missing or empty authorizes nothing. |
| `GITHUB_INVITE_INTERVAL` | no | Seconds between passes, default `60`. |

Invalid configuration is reported by variable name and exits with status 1
before any network call.

## Scheduling

The first pass starts immediately. Later passes start on fixed interval ticks
of `GITHUB_INVITE_INTERVAL` seconds. A tick that finds the previous pass still
running is skipped, so passes never overlap. A failing pass is logged and does
not stop the loop. `SIGTERM`/`SIGINT` stop the loop and wait for an in-flight
pass before exiting.

## State

Tracking lives in memory only: there is no persistent storage. A process
restart forgets the `accepted`/`gone` markers and the backoff timers. GitHub
stops listing an accepted invitation, so a forgotten marker does not cause a
second acceptance; a restart can only retry an invitation that is still
pending.

## Differences from the poller implementation

These are the unavoidable adaptations of the extraction; nothing else was
changed:

- MCP tools (`github-extra`) are replaced by native `fetch` calls to the same
  two GitHub REST endpoints, plus `GET /user` for the required identity check.
- There is no 30-second automation budget or `runIncomplete` bookkeeping. A
  pass is not cut short; the all-or-nothing listing rule is kept by ending the
  pass on a listing error.
- `MAX_INVITATION_ACCEPTS` is fixed at its default of 3, because exactly four
  environment variables are supported.
- Failure reports that were handed off to the bot session become error lines
  on stderr.
- The trust policy is configuration instead of a hardcoded login.
- Scheduling and state carry-over are provided by this service instead of the
  OpenCode automation runtime.

## Provenance

Extracted from `opencode-reconciler` `main` revision
`d491173650c29630604dd858581c392769d27a70`, file `poller/github/code.js`
(blob `168946a29bdbe2bb5fa12abee972c8cb33f58866`), and its invitation tests in
`test/poller.test.js`. The source repositories are not modified by this
extraction.

## Development

No runtime or development npm dependencies are used.

```sh
make test        # or: npm test
```

Layout:

- `src/config.js` - the four environment variables
- `src/github.js` - native-fetch GitHub client
- `src/reconcile.js` - one reconciliation pass
- `src/service.js` - periodic, non-overlapping execution
- `src/index.js` - wiring and process lifecycle
- `test/` - unit tests, including a real local HTTP server round-trip

## Docker

```sh
docker build -t github-invitations-reconciler .
docker run --rm \
  -e GITHUB_INVITE_TOKEN=... \
  -e GITHUB_INVITE_LOGIN=... \
  -e GITHUB_INVITE_ALLOWED_LOGINS=... \
  -e GITHUB_INVITE_INTERVAL=60 \
  github-invitations-reconciler
```

## Release

Releases follow the repository's semantic-release policy: `main` publishes
stable releases, `rc` publishes release candidates (prereleases). Docker images
are built and signed by the Docker workflow on version tags
(`vMAJOR.MINOR.PATCH` or `vMAJOR.MINOR.PATCH-rc.N`). A release candidate is not
promoted to stable without maintainer approval.

## Security

- The token is used only in the request header and never appears in logs,
  error messages or tracked state.
- Diagnostics are bounded, and the configured token is redacted from every
  message derived from an HTTP response or a transport error before it is
  truncated.
- Only invitations whose inviter or repository owner is explicitly trusted are
  accepted; everything else is left for a human.
