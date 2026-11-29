# iPhone and iPad stability audit — build 236

Prepared on 29 November 2026. App source:
`2509488df6ef916b1b94824e440dff18a28fad46` (includes deadline fix `50c7d02`).
Version `0.4.0`, build `236`, bundle `com.trlka.ios`, arm64, minimum iOS 17.
This is an unsigned private artifact, not a public iOS release.

## Corrected behavior

- A first room handshake that never completes now ends after 25 seconds with a
  readable retry message and releases call resources. Joining or ending cancels
  the deadline; a late timeout from an older attempt cannot end a newer call.
  The deadline does not interrupt an established call's signaling reconnects.
- An invitation retry from an ended call cannot clear the next call's waiting
  participants or display its old failure there.
- A rejected refresh token while the app is open clears the session and returns
  to login, stopping the call, account socket and incoming-call activity. Offline
  and server failures retain login. A late rejection for an older account cannot
  clear a new login. Overlapping restore attempts cannot replace newer UI state.

The audit also reviewed existing password recovery, chat draft/read-receipt
cancellation, token storage, camera/background cleanup, and appearance-save
generation guards. This is source review plus the checks below, not a claim that
every production network, account or physical-device scenario was exercised.

## Exact-source checks

- [Core and IPA CI 46277553806](https://github.com/GeraMall/FreeTalk/actions/runs/46277553806)
  succeeded: **45 core tests, zero failures**, followed by the Release device
  build and IPA verification. The seven new cases cover timeout completion,
  cancellation and replacement, expired reset-code recovery, active-session
  revocation, a late 401 after new login, and offline session preservation.
- [Focused iPhone UI CI 46277556691](https://github.com/GeraMall/FreeTalk/actions/runs/46277556691)
  succeeded: **one test with two flows**, zero failures, 23.771 seconds on the
  iPhone 16 Pro simulator. It triggers an actual mocked HTTP 401/refresh rejection
  from the home/chat path and from an active direct call, then checks login,
  the expiry explanation, and removal of both call controls and the return bar.
  These fixtures do not use a production account and are excluded from Release.
- Downloaded package SHA-256 matches CI. Local `verify_ipa.py` rechecked archive
  integrity, device architecture/version, bundled privacy/media resources and
  absence of Debug fixtures.

Logs and focused UI artifacts:

- `outputs/apple-beta236/2509488-ipa-ci.log`
- `outputs/apple-beta236/2509488-auth-ui.log`
- `outputs/apple-beta236/2509488-auth-ui/previews/iPhone-attachments/`

Prior unchanged layout/media evidence is retained, not relabelled as a new full
run: 11 iPhone + 2 iPad UI cases passed in CI `46265868326` on `f5303c5`; the
light/dark home correction was checked in CI `46268109244` on `84d25b2`.
Native two-peer media CI `46264326856` passed three camera and three screen
stop/restart cycles with remotely decoded frames. No media/rendering code changed
in this stability follow-up. Details and screenshot limitations remain in
`docs/MOBILE_REGRESSION_AUDIT_235.md`.

## Prepared package and public-distribution boundary

Package:
`outputs/apple-beta236/2509488-final-ipa/Trlka_0.4.0-236_iPhone-iPad_unsigned.ipa`

- Size: **13,127,628 bytes**.
- SHA-256: `61c8fe140491f8567e4f28b07b7b182a6cf5be7f5af276bbdd4391b533e0e9a7`.

The owner confirmed that Apple Developer is not registered. The repository has
no configured Apple signing/App Store environment; the available updater secret
is for desktop. Current IPA CI explicitly disables signing. No App Store or
TestFlight upload was attempted, and this IPA cannot be described as a public
installable update.

Background incoming-call wake via APNs/PushKit/CallKit is not implemented.
Existing calls use the audio background mode; foreground incoming calls arrive
through the account WebSocket. iOS ReplayKit currently shares TRLKA itself,
without an extension for broadcasting other apps. Physical iPhone/iPad,
Bluetooth/earpiece, locked-screen incoming calls, carrier handovers and long
network sessions remain unverified. Enrollment/signing, background incoming-call
support and physical-device validation remain before a complete public iOS launch.
