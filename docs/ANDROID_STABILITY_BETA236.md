# Android stability and public APK preparation, beta.236

Date: 2026-11-29. Native source: `df7d57e2f9fdabd31c4a7ebd58599e9ab210ac85`.
This continues the verified mobile 235 work described in
`MOBILE_REGRESSION_AUDIT_235.md`. The owner explicitly authorized mobile stability
fixes and a public release. The coordinating release published the official APK
and manifest on 2026-11-29; this audit verified the live manifest and native
settings check after publication. Full public artifact/mirror promotion is recorded
by the coordinating release.

## Confirmed fixes

- Attachment downloads now renew an expired access token once after HTTP 401,
  just like image and JSON requests. They do not write the rejected response,
  retry a 403, loop after a second 401, or append a transfer again after a local
  storage write failure.
- An in-flight refresh previously restored credentials after logout. An isolated
  real-HTTP regression reproduced this (`expected null, but was: fresh`). Session
  generation guards now reject a refresh that belongs to a signed-out or replaced
  session. The same regression passes with the fix.
- Native settings reported zero cache entries even when media existed. This
  permanently disabled the shared Clear Cache button. The bridge now reports the
  real entry count; a UI regression seeds an isolated cache file, clears it through
  the visible bundled React control, and checks its disabled state afterward.
- Settings previously returned `unavailable` for updates and opened the homepage.
  They now read a bounded official public manifest and offer the newer APK.
  Download and installation stay with the browser/Android confirmation flow.
  There is no silent installer, new install permission or arbitrary URL bridge.
  Native About hides unsupported computer autostart/automatic installation and
  uses mobile-appropriate download/save labels. Desktop behavior is unchanged.

## Audit coverage and limits

- Existing auth validation covers password policy, email/username and birth date.
  New isolated HTTP tests cover numeric password recovery, preservation of the
  expired-code API error, authenticated reply/edit/reaction/delete contracts,
  attachment authentication and logout/refresh concurrency. No live user messages
  or accounts were created, changed or deleted for these tests.
- Chat scopes are keyed by conversation; send/edit/reply and attachment failures
  preserve the draft and report an error. Uploads, downloads and SAF permissions
  were reviewed. Existing image cache expiry, account isolation, size bounds and
  clear-during-download tests remain in the suite.
- Call signaling/media and presentation are unchanged from verified 235. That
  evidence includes actual native decoded video through three camera restarts,
  browser/native relay interoperability, call-to-chat preservation, compact
  restoration after video stops, movable/swappable PiP and narrow composers.
  See the 235 report for exact evidence rather than interpreting unrelated tests
  as another physical-device call measurement.
- Lifecycle review confirms that leaving the foreground stops camera capture
  while the voice call uses its foreground service; disposing/leaving the room
  closes media, signaling and service callbacks. A killed process does not silently
  rejoin. OEM background restrictions, Bluetooth routing, push delivery and real
  cellular/Wi-Fi switching still require physical-device testing.
- Native camera background effects, local call recording and Android system-audio
  screen capture remain capability gaps. Settings/profile share the bundled web
  interface, but this does not make every desktop media capability available.
- The APK retains the existing native preview signing identity for in-place
  upgrades. This is direct APK distribution, not a Google Play publication; Play
  signing/account readiness remains a separate requirement.

## Public update contract

Before this release there was no public Android APK or Android updater manifest
on `trlka.com`; desktop update feeds must not be reused.

- Manifest: `https://trlka.com/downloads/android/latest.json`
- APK: `https://trlka.com/downloads/android/Trlka_0.4.0-beta.236_android.apk`
- JSON fields: `schemaVersion: 1`, `packageName: "io.freetalk.mobile"`,
  `versionCode: 236`, `versionName: "0.4.0-beta.236"`, `minSdk: 29`,
  `downloadUrl`, lowercase 64-character `sha256`, and `notes`.
- The client requires the exact package and versioned APK path on HTTPS
  `trlka.com:443`, without credentials, query or fragment; rejects redirects,
  incompatible Android, oversized manifests and malformed checksum fields; never offers
  a downgrade. It sends no bearer token/cookies. Hash publication supports external
  artifact verification; Android remains responsible for install/signature checks.
- Older private APKs have no working update check; their first move to 236 uses
  the official download link. Subsequent 236+ clients can check in About.

## Validation

- Local JVM: **78 tests in 19 suites, zero failures/errors**.
- Shared settings/bridge: **28 tests passed**, TypeScript check passed.
- Debug app/test APK and minified release build passed; lint has **0 errors,
  47 warnings, 7 hints**.
- Focused actual Android settings UI: **4 tests passed in 58.097 seconds**, including
  visible Clear Cache, editable/saved profile, QR shortcut persistence and all eight
  shared settings sections.
- Cloud build/UI run: https://github.com/GeraMall/FreeTalk/actions/runs/46277753954
  (source `df7d57e`) **succeeded**. The full runner reported **19 cases, zero failures,
  one intentionally skipped browser-interoperability opt-in case**. Build, JVM/lint,
  Android 36 emulator flows, phone/tablet/landscape captures and artifact upload passed.
- Exact signed release: R8/JNI verifier passed, all six 64-bit native libraries
  meet 16 KB ELF alignment and APK zip alignment passed. **Three exact-release
  runtime probes passed**: foreground microphone service, native audio factory,
  peer creation and audio SDP. The cleared crash buffer remained empty through
  subsequent UI/public update checks.
- Direct **235 → 236 upgrade retained app UID 10270** and signing identity, without
  uninstalling or clearing application data.
- After the official manifest returned HTTP 200 with version 236 and the matching
  hash, the real bundled Settings → About → Check button visibly changed from
  “Проверяем…” to **“Установлена последняя версия”**. This narrow check used the
  debug preview activity with the production Kotlin/React settings path against
  the actual public endpoint, without a mock response. Evidence:
  `outputs/mobile/beta236/about-public-current.png` and `public-latest.json`.

## Signed artifact

- File: `outputs/mobile/beta236/Trlka_0.4.0-beta.236_android.apk`
- Size: **87,848,810 bytes**
- SHA-256: `b635dbbbb0a8a609367d31db095d1569cc4f13943d6d29d2d1f8a17c922fa819`
- Signing certificate SHA-256:
  `0e976d57328c2101de52de7cf24c7c15c8ea8b18ce881bcd8f553020d42ba88c`
- Package: `io.freetalk.mobile`, version code **236**, minimum Android API **29**,
  target API **36**, `DEBUG=false`, build commit **df7d57e2f9fd**.
- Manifest and checksum sidecar: `outputs/mobile/beta236/latest.json` and
  `SHA256SUMS.txt`. The previously verified 235 package is unchanged.

Local evidence is under `outputs/mobile/beta236/`, including the failing pre-fix
logout race XML, successful build logs and final package verification.
