# iOS background incoming calls — build 237

This feature is implemented in the native iPhone/iPad app and the coordinated
API. The parent release task deployed API56/schema033 with the call routes;
APNs delivery remains disabled. The native app has not been published. The owner
has no Apple Developer enrollment/APNs credentials yet; an unsigned build cannot demonstrate
real device wake, locked-screen push delivery or a signed App Store release.

## Native flow

`AppleApplicationDelegate` retains the account and system-call adapter before
SwiftUI appears. `PKPushRegistry` receives only VoIP invitations. Its callback
reports the stable invitation UUID to `CXProvider` immediately, without awaiting
Keychain restoration, an HTTP request or a socket. The PushKit completion runs
after the report callback. Cold or unverified-account deliveries initially use
the generic name TRLKA; the authenticated status response supplies caller details.

The production `IncomingCallCoordinator` owns one logical incoming call and its
validation, answer and expiry tasks. Duplicate realtime/push deliveries do not
create a second logical call. A duplicate required PushKit report cannot end an
already-live call merely because CallKit returns an existing-UUID error. Terminal
UUIDs are retained briefly; late reports/status/answer completions cannot revive
cancelled calls. Expired/malformed legacy pushes are reported and ended promptly.

While ringing, the app maintains the account socket and checks authoritative
invitation status every three seconds. Caller cancellation, expiry and another
device's answer/decline close the system call. Cancellation is never sent through
an additional VoIP push. A fast cold decline restores the existing account first,
then sends the captured invitation response; local system UI ends immediately.

Answering checks the recipient, current invitation and microphone permission,
then accepts through the API. A locked device without prior microphone consent
fails with an instruction to open TRLKA and grant access, rather than waiting for
an invisible permission prompt. CallKit's answer action completes only after the
authenticated room acknowledges its join, before audio starts. It is bounded by
both the local deadline and the OS action timeout. An OS-timed-out action is not
subsequently fulfilled or failed.

A native system-call UUID and room identity own the join acknowledgment and
teardown. An ordinary outgoing call started during the accept request cannot be
claimed, fulfilled or hung up by that delayed incoming request. Abandoning an
answer before joining sends best-effort compensation for its captured invitation.
The backend permits this only for the accepting session before an active invitee
participant exists. Account-epoch checks suppress cleanup after logout/account
replacement, including a later login to the same account.

## Audio and lifecycle

Only managed incoming calls enable WebRTC manual audio. Audio remains disabled
until CallKit's `didActivate`; `didDeactivate` stops it and forwards the external
activation change to `RTCAudioSession`. RTC category/mode/route changes use its
configuration lock. Normal outgoing calls retain their existing activation path
and explicitly leave manual mode, including a late deactivation from the previous
system call. Mute, end, provider reset and native termination are synchronized
without recursively ending another call. A managed incoming call ends when its
last remote participant leaves. Generic rooms retain their existing behavior.

Backgrounding still stops camera capture while retaining the voice call. The
implementation does not use fake audio, periodic fake calls, or VoIP pushes for
messages, cancellation or unrelated notifications. Keychain credentials retain
`AfterFirstUnlockThisDeviceOnly`; unavailable protected data/network failures do
not erase a valid login.

## Required server contract

Native237 requires the coordinated API56/schema033 routes deployed by the parent
release task. Older servers do not implement its authoritative status check.

- `PUT /v1/me/apple-voip-device` with `{token, environment}` registers the current
  authenticated session. Environment is `sandbox` or `production`. The response
  is `{ok, enabled}`; missing provider credentials return `enabled: false`.
- `DELETE /v1/me/apple-voip-device` accepts an optional `{token}` to avoid deleting
  a replacement token during invalidation. Session revocation independently
  prevents delivery. Registration retries on transient failures and foreground
  recovery; raw tokens and credentials are not logged.
- The initial APNs payload contains `type: incoming-call`, `invitationId`,
  `callUUID` equal to that UUID, `recipientId`, `roomId`, `inviter` and `expiresAt`.
- `GET /v1/call-invitations/:id` returns `{invitation}` containing `id`, `callUUID`,
  `recipientId`, `status`, `roomId`, optional `chatId`, `inviter`, and `expiresAt`.
  Only the invitee may read it. Pending status requires a live caller/room,
  unexpired invitation and current access.
- Existing `POST /v1/call-invitations/:id/respond` handles accept/decline, including
  the same-session accepted-before-join compensation. Realtime resolution remains
  `call-invitation-resolved`; own in-flight acceptance is distinguished from an
  answer on another device.

## Signing and activation setup

The app declares the audio/VoIP background modes and an `aps-environment`
entitlement. Debug defaults to `development`; Release defaults to `production`.
Both Info.plist and entitlements use `TRLKA_APNS_ENVIRONMENT`. Runtime device
registration maps `development` to sandbox and never guesses from `#if DEBUG`.
The topic is the app's bundle identifier plus `.voip`.

After Apple Developer enrollment, configure the `com.trlka.ios` app identifier,
Push Notifications capability, matching provisioning, and server APNs credentials
outside Git. The signed archive script accepts `DEVELOPMENT_TEAM` and an optional
`TRLKA_APNS_ENVIRONMENT` override, extracts the actual signed entitlements, and
fails if the provisioned environment/topic/bundle differs from the app settings.
Unsigned CI validates configuration intent only; it does not prove provisioning.

Before public release, verify on a physical signed iPhone/iPad: cold launch,
locked screen after first unlock, foreground/background, Focus/DND, duplicate
pushes, remote cancellation and other-device answer, denied microphone permission,
accept/decline/timeout, logout and token rotation, two-way audio/Bluetooth/earpiece,
camera backgrounding, network changes and repeated calls. Real APNs delivery and
these hardware behaviors remain unverified until those prerequisites exist.

## Verification

Native source: `206f75497f7b3e988aadebd1ddb2f114cf9da02d`.
[Core and Release CI 46282120457](https://github.com/GeraMall/FreeTalk/actions/runs/46282120457)
passed **60 tests with zero failures**, including 13 incoming-call lifecycle
cases and the authenticated device/status contract. The delayed-accept/outgoing
race found in independent review is fixed and covered by its admission regression.
Release237 compiled with the actual WebRTC154/CallKit/PushKit interfaces, and
the downloaded IPA passed the local archive verifier and matched the CI hash.

Package:
`outputs/apple-beta237/206f754-final-ipa/Trlka_0.4.0-237_iPhone-iPad_unsigned.ipa`
(13,251,606 bytes; SHA-256
`9a248376fad5216680d3d611b49229680e11b859d226f4f2866d0cc31ece7675`).
Core/Release log: `outputs/apple-beta237/206f754-ipa-ci.log`.

The complete existing simulator UI regression passed in
[CI 46282122939](https://github.com/GeraMall/FreeTalk/actions/runs/46282122939):
**12 iPhone tests and 2 iPad tests, zero failures**, on the same native source.
This covers camera/PiP swapping and dragging, camera-off layout recovery,
screen-share orientation, call minimization with usable chat, room chat,
shared tablet, QR preferences, composer/keyboard, profile blocking/deletion,
and revoked-session cleanup back to login with the active call released.
Log: `outputs/apple-beta237/206f754-full-ui.log`; previews and XCTest results:
`outputs/apple-beta237/206f754-full-ui/`.

The coordinator/API tests use deterministic system and network adapters; they
exercise production lifecycle code, not APNs delivery. Existing simulator UI tests
protect chat, camera, layout and account flows. A successful compile is not a
physical audio or push-delivery result.

## Primary references

- [Apple: responding to VoIP notifications](https://developer.apple.com/documentation/pushkit/responding-to-voip-notifications-from-pushkit)
- [Apple: VoIP push type and reporting obligation](https://developer.apple.com/documentation/pushkit/pkpushtype/voip)
- [Apple: timed-out CallKit actions](https://developer.apple.com/documentation/callkit/cxproviderdelegate/provider(_:timedoutperforming:))
- [Apple: CallKit audio activation](https://developer.apple.com/videos/play/wwdc2016/230/)
- [WebRTC: RTCAudioSession activation and manual audio contract](https://webrtc.googlesource.com/src/+/refs/heads/main/sdk/objc/components/audio/RTCAudioSession.h)
