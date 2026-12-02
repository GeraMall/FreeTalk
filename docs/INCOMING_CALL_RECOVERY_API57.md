# Incoming-call recovery — API beta.57

Source: `db1d33f6bd1588368f4365f0357b39dca63aea72`.

This update restores a pending invitation after an authenticated account socket
reconnects. The existing live-call, caller-presence, expiry, session, block and
private-room access checks still apply. It does not create another invitation or
send another VoIP push for a replay.

- Account WebSocket authentication sends `ready` first, then replays eligible
  pending incoming-call events to that exact socket. Reconnecting one device
  does not replay an alert on its healthy sibling device.
- Registration, live delivery and replay share per-socket deduplication and
  terminal-event fencing. An invitation resolved while the snapshot loads cannot
  reappear from that older snapshot.
- `GET /v1/me/call-invitations` is authenticated and private/no-store. It returns
  at most eight eligible incoming-call events in ascending creation order so the
  newest invitation remains last. Foreign, expired, answered, ended, blocked,
  explicitly removed and revoked-session invitations are excluded.
- The existing private-call ACL, iOS PushKit/APNs provider, compensation/answer
  ownership, database schema 033 and production dependencies remain intact.

## Verification

- All 189 API unit tests, typecheck/build and full workspace checks passed.
- [PostgreSQL16 / HTTP / WebSocket CI46899590296](https://github.com/GeraMall/FreeTalk/actions/runs/46899590296)
  passed 12 contract groups, including reconnect recovery, ready-before-replay,
  sibling-device isolation and exclusion of stale or unauthorized calls.
- Actual local PostgreSQL17, API57, signaling and two Chrome clients passed five
  incoming-call regression groups. These include a modal above another native
  HTML dialog, real decoded/progressing ringtone playback, cancellation,
  offline/reload recovery, accepting with 48 received audio RTP packets,
  decline while in an existing room and a first invitation POST503 followed by
  one successful retry with one pending UUID. No installed Windows/Tauri launch,
  native Mac notification or human-audible verification is claimed.
- A separate real compatibility run confirmed that beta.238 clients still show
  the incoming call above another modal, play decoded/progressing ringtone audio,
  accept successfully and receive audio RTP packets with the existing API56.
  Its missing snapshot endpoint returns the expected 404 and is handled by the
  client. The UI/ringtone fix can therefore be released independently while
  API57 reconnect recovery waits for the deployment guard.

The unchanged API56/browser baseline reproduced two defects: a plain incoming
portal is obscured and cannot receive pointer input when a native dialog is
already modal, while a recipient reconnecting during the invitation TTL receives
only `ready` and no pending incoming call. UI/top-layer and ringtone-path changes
belong to the corresponding beta.238 client/web release.

## Prepared production artifact

Archive: `outputs/api57-release/freetalk-api-57.tar.gz`.

SHA256: `ad6f0e92da5b60611587124a7007ca2306176388010a400cf373847c6c055a0c`.

The archive uses the exact existing locked production dependency/vendor snapshot.
Its 140 tar members are regular files/directories with allowed relative paths;
all 12 critical file hashes match the artifact metadata. Private-call ACL,
invitation-state, Apple VoIP/provider and migration033 bytes match the live API56.

The prepared API-only deployer verifies primary fencing, database role/schema,
the current API56 hashes/PIDs, unchanged service/environment hashes and an empty
active-room snapshot. It stages dependencies without starting a shadow API,
renames the old API into a rollback directory, swaps the new API and restarts only
`freetalk-api`. Health57 and unchanged signaling PID are mandatory; a failed swap
or health check restores the previous directory/service automatically. It does
not run migrations, change credentials, restart signaling or modify failover.

## Production status

Prepared, not installed yet. The active-room guard currently reports one live
room, so the API56 service and production files have not been replaced. Standard
deployment may proceed only after an empty snapshot and all guards pass. A short
API-only account reconnect while rooms remain active requires the owner's
explicit authorization; it must never be inferred from elapsed time.

Readiness evidence: `D:/DevCache/trlka-release-238/evidence/api57/`.
