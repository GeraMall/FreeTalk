# macOS incoming calls — beta.237

The running Mac application receives authenticated incoming calls independently of the renderer. Rust handles the account WebSocket, heartbeat, transient reconnect, account ownership and invitation deduplication before placing an event in the renderer queue. Swift owns the system notification, native ringtone, cancellation and server deadline. Closing the main window continues to hide the running application as before.

The existing incoming-call dialog and room media transport remain in use. Accept/open notification actions foreground the main window; a new authenticated, invitee-only status request verifies the live invitation before the client accepts or joins its room. Logout and account changes invalidate old callbacks and remove ringing/notification state. One account can have several account-realtime clients without duplicate ringing or premature cancellation when a single client closes.

App Nap activity permits normal display and system sleep. The feature does not wake a sleeping/offline Mac and does not receive calls after **Quit completely**. On actual wake it replaces stale account transports; activation/unlock preserves an ongoing call and reconciles known invitation status. Notification visibility on the lock screen is controlled by macOS permissions and Focus settings. Ringtone enabled/volume preferences are honored; native ringing uses the macOS default audio output.

## Sources

- Mac executable source: `c6873538f7553948068c4da3ee7186093e5b8d41`, based on public Mac beta.236 `38039ad8c76ff4810c977ae14b12be2f5359682f`.
- Windows beta.237 is a separate version-only build from `a5692804736e0ea7c78df8d2c042d1d15f332411`; exactly six version constants differ from public Windows beta.236, and its native capture pipeline is preserved.
- API beta.56 already supplies the authenticated invitation-status endpoint. This release requires no API/signaling restart or schema migration.
- Linux, Android and web app remain on their existing beta.236 channels. Only Windows and Mac download links and their shared Tauri updater feed advance to beta.237.

## Verification

- Final full workspace checks: formatting, lint, typecheck, all unit suites (including 605 desktop tests) and production builds passed.
- Final focused JS account/invitation/resume/permission regressions: 34 tests passed.
- Native Swift bridge runs inside a separate hidden test bundle, using the exact production C ABI and ringtone. Executable assertions cover account configuration, real NSSound playback progress, deduplication, absolute expiry, replacement/cancellation, transport loss, malformed/stale invitations and logout cleanup.
- Native Rust tests include a real loopback WebSocket whose renderer queue is deliberately unread: authenticated receipt, incoming/resolved events, Ping/Pong and reconnect/reauthentication must continue natively. Three unsuccessful reconnects hand control back to the existing JS endpoint pool; terminal authentication/revocation reasons remain readable behind queued events. A separate absolute pre-auth deadline cannot be extended by heartbeats.
- Final [native CI 46287885333](https://github.com/GeraMall/FreeTalk/actions/runs/46287885333) passed on the exact Mac source: 13 Rust tests and 8 Swift executable checks. One additional Notification Center delivery/removal check is explicitly unavailable because the isolated bundle is `not-determined` and never requests consent.
- Windows [artifact-only CI 46285609558](https://github.com/GeraMall/FreeTalk/actions/runs/46285609558) passed all checks and 876 tests. Its updater signature, PE versions and normal product identity were independently verified. Authenticode signing is unchanged; a rejected earlier local preview launch was not retried or bypassed.
- Final Mac [artifact-only CI 46287885711](https://github.com/GeraMall/FreeTalk/actions/runs/46287885711) passed on the exact Mac source, including native compilation, screen-capture regressions, production-frontend checks, app/DMG packaging, arm64/version checks, Swift runtime paths and updater signature verification. Independent downloaded-artifact verification is recorded with publication results below.

A hosted hidden-window test is not a physical lock-screen test. Actual OS banner presentation and audible output heard by a person are not claimed.

Physical acceptance still requires an awake Mac with Trlka running: authorize notifications, minimize the window, call from another account, cancel and repeat; then repeat while locked and answer after unlocking. Verify expiry/caller cancellation removes the alert, and **Quit completely** leaves no ringing process.

## Publication — 29 November 2026

- [Desktop beta.237](https://github.com/GeraMall/FreeTalk/releases/tag/desktop-v0.4.0-beta.237) is public and marked latest. All eight uploaded assets match local size/SHA256 metadata; public signatures, installer headers and DMG trailer were checked after publication.
- Independently downloaded Mac packages matched the exact successful CI source. The app is arm64, has identity `io.freetalk.desktop`, version `0.4.0-beta.237`, minimum macOS 11.0, native AppKit/UserNotifications links and `/usr/lib/swift` RPATH. Updater Ed25519 verification passed. DMG SHA256: `611f497d4d78880d52f35f1009537c591cc79032aaf924c50cb89dc9a86d372d`; updater archive: `d6fd6ff16f906582e856ff7cf0b452216c26abeb242d57b851f61f04de14dfcf`.
- The public GitHub updater, site updater and both API-host mirrors return byte-identical beta.237 manifests: SHA256 `5e28140e36e657f2f80e483bab3971ad0d81d75e85d844fd8397be2961d6dc51`.
- Windows/Mac site links are beta.237. All five public download buttons pass range/header/size checks; Linux and Android remain beta.236. Landing-source commit: `e8f7e54`. Live landing SHA256: `97d2a09863741c7394e585c838eb58ab222e05d26584a491866b5c6ca73cba4c`.
- Publication used guarded atomic replacement of two static files with original-file backups under `/root/trlka-ha/release237/backups`. No API/signaling service restart was performed.
- HA export/sync completed for snapshot `2026-11-29T17:23:36Z`. Actual reserve landing/feed hashes equal the primary, its role is `reserve`, PostgreSQL remains in recovery and API/signaling services remain inactive. Primary services remain active. Both public API health routes return HTTP 200 and API beta.56.
- Linux/Android updater feeds, web app index and web manifest remain byte-identical to pre-release snapshots.

Detailed local evidence: `D:/DevCache/trlka-release-237/evidence/`. The physical-device acceptance limitation above remains explicit.
