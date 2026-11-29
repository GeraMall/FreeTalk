# Apple incoming calls — API 56 / schema 033

This change prepares real PushKit incoming-call delivery for the native iOS app.
It does not enable APNs by itself. An Apple Developer account, appropriate app
entitlements/provisioning and an APNs signing key are not yet configured. Unit
tests, an isolated HTTP/2 server and a disposable PostgreSQL/API integration
test do not establish that a physical locked iPhone receives a call.

## Public API contract

All routes require the existing authenticated account session.

| Route                                            | Request / result                                                                                                                                                                                                                     |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PUT /v1/me/apple-voip-device`                   | Strict JSON `{ "token": "<hex>", "environment": "sandbox" \| "production" }`; returns `{ "ok": true, "enabled": false \| true }`.                                                                                                    |
| `DELETE /v1/me/apple-voip-device`                | No body removes this session's registration. Optional `{ "token": "<hex>" }` only removes that exact token for this session; returns `{ "ok": true }`.                                                                               |
| `GET /v1/call-invitations/:id`                   | Invitee-only status, `Cache-Control: private, no-store`. Caller/outsider receives 404. Returns `{ "invitation": { "id", "callUUID", "recipientId", "status", "roomId", "chatId", "inviter", "expiresAt" } }`.                        |
| Existing `POST /v1/call-invitations/:id/respond` | The same live-call and access checks apply at acceptance. A late, ended, blocked or already answered invitation returns 409. The accepting session can compensate with `action: "decline"` before its account joins (details below). |

Tokens accept an even number of hexadecimal characters between 32 and 512, not
one assumed fixed token size. The server obtains session/account ownership from
authentication. One registration belongs to one session; rebinding the same
environment/token to a new authenticated session removes its previous owner.
Unchanged registrations preserve generation; rotation changes it. A stale
client invalidation can therefore delete only its captured token. Logout and
other session revocation also remove registrations through a database trigger.

Acceptance records `accepted_session_id`. If the accepting client hangs up or
cannot obtain microphone permission before joining, it may send the existing
`decline` action. An accepted invitation changes to declined only for that exact
session and while no active participant for the invitee is recorded in the call.
Another device cannot cancel the answer; a client already in the call must use
the ordinary leave path. The response transaction and participant start/join
writes serialize on the call row. The status check is re-read after acquiring
that lock; it does not rely on the client's earlier connecting-state snapshot.
As with all signaling events, delivery to the API is asynchronous; the native
client must still cancel its in-flight local join when hanging up.

The initial APNs payload is the existing incoming-call event with explicit
recipient and a stable CallKit UUID:

```json
{
  "aps": { "content-available": 1 },
  "type": "incoming-call",
  "invitationId": "<invitation UUID>",
  "callUUID": "<same invitation UUID>",
  "recipientId": "<invitee account UUID>",
  "roomId": "<room code>",
  "inviter": { "id": "<caller UUID>", "displayName": "Caller", "avatarUrl": null },
  "expiresAt": "<ISO timestamp>"
}
```

The iOS app must report the incoming call to CallKit promptly on PushKit receipt,
before waiting for authentication/network. It then restores authentication,
checks the recipient, connects the authenticated realtime socket and fetches
the invitation status. A mismatched account or unavailable call must end the
reported call. Local logout must not depend on a successful DELETE request.

## Delivery and cancellation

- APNs is called only from actual incoming invitation creation. No test or
  generic notification endpoint can produce a VoIP push.
- Headers: `apns-push-type: voip`, `apns-topic: com.trlka.ios.voip`,
  `apns-priority: 10`, `apns-expiration: 0`, `apns-id: <invitation UUID>`.
  Production and sandbox authorities are fixed in code. Payloads exceed neither
  the 5 KiB limit nor the invitation's lifetime.
- Each invitation/device pair is claimed once. No automatic transport retry is
  attempted, because a lost HTTP response can follow an accepted APNs request.
  Refreshing the same pending invitation does not ring the same device twice.
- Eligibility is checked before claiming and again after the APNs connection
  opens: active refresh session, pending/unexpired invitation, live call, active
  inviter, neither user deleted, no bilateral block or explicit removal.
  Existing private-call ACL behavior is preserved; an invitation may authorize
  a nonmember, but not someone explicitly removed after that invitation.
- Caller departure, room end and reconciliation resolve pending invitations as
  `missed` and publish authenticated `call-invitation-resolved` events. The
  one-second invitation timer also catches stale state. There are **no
  cancellation-only or update VoIP pushes**. The client reconciles using the
  authenticated connection/status endpoint and its expiry deadline.
- APNs delivery is best effort. An already accepted push cannot be recalled by
  a later logout/cancellation, even with expiration zero. Immediate client
  status/account reconciliation remains necessary; the server does not claim
  atomic cancellation of packets already accepted by Apple.
- Token invalidation (400 BadDeviceToken/DeviceTokenNotForTopic or 410
  Unregistered) deletes only the matching token/environment/generation and
  exact registration timestamp. A late 410 cannot delete a newer registration.
- ES256 provider JWTs are cached for 50 minutes. A 403 ExpiredProviderToken or
  InvalidProviderToken clears the cache for the next real call, without retrying
  the current call. HTTP/2 connect and request deadlines are 3 and 5 seconds.
  APNs response bodies, device tokens, credentials and payloads are not logged.

Schema 033 adds `call_invitations.accepted_session_id`, `apple_voip_devices`,
`apple_voip_deliveries` and the session
revocation trigger. Foreign keys cascade on session/device/invitation deletion.
The existing 15-minute maintenance timer prunes at most 1000 old claims and 1000
expired/revoked registrations per pass using row locks and `SKIP LOCKED`. Claims
are removable only after one day and after their invitation expires; active
claims survive maintenance and cannot become eligible for replay.

## Safe activation and rollback

Without all three credential variables below, the provider remains absent and
performs no APNs network activity. Registration can still succeed with
`enabled: false`. Partial credential configuration fails startup clearly.

| Variable                | Purpose                                                           |
| ----------------------- | ----------------------------------------------------------------- |
| `APNS_TEAM_ID`          | Apple's 10-character team ID.                                     |
| `APNS_KEY_ID`           | Apple's 10-character APNs key ID.                                 |
| `APNS_PRIVATE_KEY_PATH` | Absolute service-readable path to the EC P-256 `.p8` private key. |
| `APNS_VOIP_TOPIC`       | Optional; only `com.trlka.ios.voip` is allowed.                   |

Do not paste the key into chat, repository, logs or a command line. Provision a
protected file through the deployment operator's secure path; prefer a systemd
credential where available. If existing HA tooling manages `/etc/freetalk/*`,
use a flat protected file compatible with that tooling, not an unreviewed
subdirectory. Restrict file access to the service identity, verify replication
and file permissions on both hosts, and set only the file path in the service
environment. Client signing must use bundle ID `com.trlka.ios` and correct
PushKit/APNs environment; development tokens go to sandbox, distribution tokens
to production.

Before activation: complete actual Apple account/capabilities/provisioning,
verify the key/topic against Apple, run the isolated CI suite, then test a signed
build on a real iPhone: foreground/background/locked incoming call, accept,
decline, caller cancellation, expired call, logout/account switch, and token
rotation. Check both directions and repeated calls. No credentials or physical
APNs delivery were available during this implementation.

API deployment belongs to the coordinated primary/replica release procedure:
back up the current artifact, apply additive migration 033, verify primary and
zero active rooms immediately before restart, swap the built API atomically and
check health/auth/ordinary room/private-call ACL behavior. Keep APNs credentials
absent for the initial API-only deployment. Rollback can restore API 55 while
leaving additive tables/trigger in place; never drop live session or invitation
data. Disabling APNs again requires removing all three credential variables and
restarting at the same guarded maintenance point.

## Verification

Local API typecheck, ESLint and isolated unit tests cover registration auth,
rotation/revocation, live-call eligibility, cleanup bounds, exact-token deletion,
deduplication, expiry and realtime-only cancellation. HTTP/2 tests use a local
server and generated P-256 fixture key to verify JWT signatures, headers,
payloads, environment routing, cache refresh, invalid token responses, malformed
responses, request timeout and stale authorization. They never connect to APNs.

`.github/workflows/api-apple-voip.yml` builds and tests the API, applies migrations
to a fresh PostgreSQL 16 database and runs `scripts/tests/apple-voip-pg.mjs`.
That script exercises actual routes and delivery SQL with a local transport
boundary. Its report and API log are retained as a CI artifact. Record the final
CI run separately; no success is inferred before the run completes.

Apple references:

- [Responding to VoIP notifications from PushKit](https://developer.apple.com/documentation/pushkit/responding-to-voip-notifications-from-pushkit)
- [Sending notification requests to APNs](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns)
- [Token-based APNs connections](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns)
- [Handling APNs responses](https://developer.apple.com/documentation/usernotifications/handling-notification-responses-from-apns)

## Installed production state — 2026-11-29

Root installed API `0.4.0-beta.56` and additive schema
`033_apple_voip_push` on Moscow primary185.225.201.129 after successful exact-source
CI46282171132 (`0a416cba3af1baa89052416fad0f975636eb8ae1`). It passed 181 API tests,
typecheck/build, all fresh PostgreSQL16 migrations and eight real HTTP/SQL
integration groups. The final test includes the actual internal participant-join
route, same-session pre-join cancellation and revocation/cleanup triggers.

Installed archive SHA256:
`0e45c93e8b73170c38d63b622658c39360c38188dc75704f178a6a098c77caed`.
Locked production dependencies were preserved; no dependency was added for APNs.
Primary/zero-active-room guards passed immediately before migration and API-only
swap. No shadow API with duplicate workers was started against the live database.
Signaling was not restarted. Rollback directory:
`/opt/freetalk/api-rollback-56-20261129T160802Z`.

Both public API hosts returned health200/version56 and401 for unauthenticated
invitation-status access. Existing private-room ACL compiled file remained byte
identical (`dd718995906dc7b3ccdab12c05a11a2ba3f71d9f600dd5ae167b1a4cb91d7b53`).
HA export/sync completed at snapshot `2026-11-29T16:08:54Z`; the reserve191.44.38.60
has matching API/provider/migration hashes and replicated schema033, while its
API/signaling services remain stopped as required by its role.

The running primary has **APNs credentials absent / provider disabled**. TLS
HTTP/2 connections to both Apple's production and sandbox APNs endpoints passed;
these connection-only probes sent no notification and do not establish push
acceptance or phone delivery. No Apple key, signed native provisioning or physical
device was available. Native237 remains a prepared unsigned build; enabling real
background calls still requires that activation and signed-device verification.

Evidence: `outputs/apple-voip-ci/final-success/report.json` and
`outputs/apple-voip-release/{installed-primary.json,installed-reserve.json,apns-connectivity.jsonl}`.
