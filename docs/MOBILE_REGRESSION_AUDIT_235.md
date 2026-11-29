# Mobile calls regression audit, preview 235

Date: 2026-11-29. Native baseline: `e2df312` (private Android/iOS 234).
Web baseline: `1b2dc68` (published web 234 with canonical invitation links).
This is an isolated preview; no API, signaling, updater feed or production site
was changed by this audit.

## Confirmed issues and changes

- **Android call authentication:** room creation, pasted links and invitation
  acceptance passed the cached access token directly into signaling. A token
  that expired while the account remained open could reject a new call.
  All entry points now call the existing authenticated `realtimeToken()` method
  immediately before the handshake; its HTTP path renews expired sessions.
- **Android overlapping starts:** repeated taps could create multiple chat-call
  registrations or replace a live room socket. A single pending attempt now
  lasts through server acceptance/rejection, has a 25-second deadline, and is
  released on errors, cancellation and disposal. Another room cannot replace
  an ongoing call. A rejected handshake closes its socket and heartbeat.
- **Android chat shortcut:** a call invitation can arrive before the cached chat
  list contains its conversation. The shortcut used to minimize the call
  without opening that chat. It now fetches the chat list when the conversation
  is missing, while retaining the running media instance.
- **Canonical pasted links:** `/app/?join=CODE` was not accepted by either native
  parser even though the public invitation flow uses it. Android now accepts
  both `room` and `join` query parameters on its allowlisted hosts; the Apple
  owner added the corresponding parsing fix and test.
- **Presentation state:** focus could refer to a participant's obsolete media
  source after camera shutdown. The native implementations now resolve the
  participant and source together, restore voice presentation after video stops,
  and retain the peer avatar when the user expands their own camera.
- **Android remote video restart:** local capture alone was insufficient to
  establish that the other participant received restarted video. A transport
  regression found reused capture identity and stale receiver classification.
  Capture tracks now have distinct IDs, the video sender is retained across
  toggles, and negotiated MID mapping is authoritative for received media.
- **Incoming iOS direct calls:** resolving only a chat ID was insufficient to
  choose the direct-call layout. The Apple owner now loads the attached chat
  after joining, including incoming invitations and pasted room links.

## Verification matrix

| Area | Evidence required in this preview |
| --- | --- |
| Call admission | Existing API ACL regression tests; native chat registration precedes room creation and invitation acceptance precedes join. No client-supplied access bypass is introduced. |
| Android start lifecycle | `CallStartGateTest`: duplicate starts, existing call protection, stale timeout isolation, cancellation/failure release; whole JVM suite and exact compiled APK. |
| Native auth/settings/chat | Existing auth, session endpoint, chat parity, settings policy, cache and room tests; run the current suite, not historical 231/234 counts. |
| Audio lifecycle | Android native start/close/restart instrumentation; sustained capture; real peer or browser RTP test where available. |
| Camera lifecycle | Native frame acquisition, stop/start, camera swap, permissions and off-state fallback. UI preview alone is not camera-media validation. |
| Direct voice | Remote circular avatar; compact list when more people join; correct waiting/connection/mute states; dark/light contrast. |
| Direct video | Remote main video, local PiP, drag bounds, tap swap, single camera, camera stop, participant departure, portrait/landscape. |
| Group/tablet layout | Shared tile dimensions while video is active; voice sizes restored after last camera stops; scroll/accessibility when participants do not fit. |
| Chat during call | Open related chat and type; return to call without disposing media; handle stale conversation list and keyboard insets. |
| Android package | Same application ID and signing certificate as 234; install/upgrade; R8 WebRTC JNI verification; clean crash buffer. |
| Apple package | Core unit tests, iPhone/iPad UI tests and media test on macOS CI; verify package build and resources. Unsigned IPA is not installable or store-ready. |
| Mobile web | Existing App call/chat lifecycle tests plus new presentation tests and actual narrow/wide browser layouts. |

## Source audit conclusions and remaining boundaries

Native clients already register private chat calls before creating their room
and accept invitations via the authenticated API before joining. The deployed
server is responsible for membership/invitation authorization; no new client
token format is required. This source review does not replace a live account
permission test and does not establish that every carrier route works.

Android keeps `NativeRoomScreen` composed while a call is minimized, and iOS
keeps `CallController` in `AccountStore`. Therefore opening a chat should not
tear down media; regression tests must continue to exercise this invariant.
Both native clients stop camera capture when the application enters the
background. Foreground return should show the accurate off state rather than
a stale video tile.

Android's known room-link hosts remain restricted. iOS paste parsing supports
the canonical URL, but native universal-link launch requires app-associated
domains and signing configuration. Existing iOS background incoming-call
delivery still needs APNs/CallKit; this visual/call-lifecycle change does not
implement that service. A physical Android/iPhone/tablet call across real
networks remains a separate validation requirement.

## Local validation setup

- Android SDK: `D:/FreeTalk/.toolchains/android-sdk`.
- Java 17: `C:/Program Files/Microsoft/jdk-17.0.20.101-hotspot`.
  The moved D: JDK stalled during local Gradle startup and is not the verified
  runtime for this preview.
- Existing AVD: `D:/Android/avd/trlka_android_224.avd` (Android 36 x86-64).
- Prior signed preview: `D:/DevCache/trlka-call-layout-mobile/outputs/mobile/beta234/Trlka_0.4.0-beta.234_android.apk`.
- Native Android release uses the previous native preview signing key; the old
  `scripts/android/build-beta.ps1` targets Tauri Android and must not be used to
  replace `io.freetalk.mobile`.

Results below refer to the exact tested source/package. Previous release
reports are historical evidence only, not results for 235. Apple final UI and
package evidence is tracked by the Apple platform owner while its CI completes.

## Android package and completed checks

Production APK source: `a09b78b`. The later `f149d67` changes only the debug
preview's camera-button state; it does not change the packaged production code.
Package: `outputs/mobile/beta235/Trlka_0.4.0-beta.235_android.apk`, 87,847,626 bytes.
SHA-256: `4a0b54ead18a3e77b8905f17349af489494a2bb442584979fe604219e828142f`.

- The current JVM XML reports 17 suites / 67 tests, zero failures or errors.
  Lint reports zero errors, with 47 warnings and 7 hints remaining; this is not
  a claim of a warning-free project.
- `final-polished-instrumentation.txt` reports `OK (18 tests)` in 53.012 seconds.
  The opt-in browser interop case is run separately, not counted as a network
  success merely because the default suite completed.
- Hosted Android CI [46265756793](https://github.com/GeraMall/FreeTalk/actions/runs/46265756793)
  completed successfully on 29 November 2026 for the exact APK source `a09b78b`.
  Build, JVM tests, lint and Android 36 emulator checks passed: 18 instrumented
  cases completed, with zero failures and the single opt-in browser case skipped.
  Phone/tablet/landscape screenshot capture and artifact upload also completed.
  The optional `calls235` screenshot-directory pull was unavailable after the
  connected-test cleanup; detailed call screenshots remain the separately
  verified local captures. The store AAB step was intentionally skipped by this
  preview workflow. Full runner log: `outputs/mobile/beta235/final-cloud-ci.log`.
- `composer-320-instrumentation.txt` and `composer-360-instrumentation.txt` each
  pass their keyboard, composer and GIF/sticker menu case at the respective
  narrow phone width.
- `stable-video-three-cycles.txt` passes the two-native-peer test with three
  camera restarts and a camera-facing switch on the same peer connection,
  sender and receiver. The test asserts decoded remote frames and one video
  m-line rather than only local capture state.
- `browser-camera-relay-interop.txt` passes the real browser/native interop
  case in 43.085 seconds. The paired web evidence is
  `D:/DevCache/trlka-web-calls-235/output/playwright/android-browser-interop-result.txt`.
  It records an eventual connected relay path, both audio RTP counters at 15,
  and three new camera tracks decoded by Android: cumulative frame counts
  6 / 14 / 22 (320×180, then 640×360 twice). The remote camera state clears
  between cycles. This is a short functional interop check, not a performance
  or 2K-quality benchmark; the harness also recorded earlier connection retries.
- `upgrade-release-runtime.txt` records 234 → 235 installation with the same
  package UID 10270 and three successful release/R8/JNI audio factory + SDP
  probes. Signing-certificate continuity, ZIP alignment and all six native
  libraries' 16 KB alignment were checked during packaging. The test AVD's
  crash buffer was cleared before those probes and
  `final-release-crash-buffer.txt` is empty afterward.

The latest visual pass also covers the user's whole-mobile-app feedback:
compact circular call controls with labels below, a clearly labelled native
Chat action, shared primary/header controls, scoped bundled settings styling,
and a composer secondary-actions menu. Home, recent calls, Friends and History
now use theme-aware surfaces; the light-theme dark-on-dark card regression was
reproduced and corrected. `home-light-checked.png` verifies both the hero and
recent room card after correction. Android/iOS changes are native-app work;
the separate Windows executable is only a mobile-web layout viewer.

Physical Android/iPhone/tablet and long-running carrier/network coverage remains
outside these emulator, browser and CI checks. No public update was published.

## Final Apple package and verification

The final iPhone/iPad source is `84d25b229d43c45c8f7c8e5bd62b06260cb3e424`.
The unsigned device archive is
`outputs/apple-beta235/84d25b2-final-ipa/Trlka_0.4.0-235_iPhone-iPad_unsigned.ipa`
(13,119,852 bytes; SHA-256
`cb4fb6a6d8563d609ced78a333bd5144b7964b67e6fb06cc1360967fa12c8c91`).
CI [46268111933](https://github.com/GeraMall/FreeTalk/actions/runs/46268111933)
built and verified the arm64 iOS 17+ archive for iPhone and iPad. The downloaded
file independently matches the CI hash. Debug fixtures are excluded.

- 38 core tests passed. The native media regression on unchanged media sources
  passed three camera and three screen restarts, with frames decoded by the
  second peer (log `outputs/apple-beta235/native-media-three-cycles.log`).
- Full UI CI [46265868326](https://github.com/GeraMall/FreeTalk/actions/runs/46265868326)
  passed 11/11 iPhone and 2/2 iPad cases on `f5303c5`: voice avatar/list,
  camera/PiP drag and swap, rotation, camera stop/restart, screen sharing,
  chat/keyboard/navigation, QR settings and account controls. Detailed log:
  `outputs/apple-beta235/f530-final-ui.log`.
- The PiP drag bug used a moving local coordinate space; global drag
  coordinates now keep the preview under the finger. Strict UI assertions
  passed. Some XCTest landscape PNG attachments were cropped by the screenshot
  harness and are not usable visual evidence; rotation/bounds assertions and
  stable simulator screenshots are reported separately.
- Manual review found a stale dark creation card on the light home screen.
  The only app change after the full UI pass rebuilds that card when its palette
  is restored; the room input remains in parent state, and call/navigation code
  is unchanged. Targeted CI
  [46268109244](https://github.com/GeraMall/FreeTalk/actions/runs/46268109244)
  passed, with dark/light home and forced-dark login screenshots independently
  reviewed under `outputs/apple-beta235/84d25b2-home-check/previews`.

The IPA is unsigned and cannot be presented as an installable TestFlight/App Store
release. Apple signing is still required. Background incoming-call wake through
PushKit/CallKit is not implemented, and no physical iPhone validation was done.
