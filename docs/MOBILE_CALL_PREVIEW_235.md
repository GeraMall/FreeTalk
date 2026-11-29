# Mobile call layout, private Windows preview 235

This branch contains the mobile-web call changes and a separate Windows viewer
for reviewing them. It is based on public web commit `1b2dc68`; it is not a public
Windows update or a production deployment.

## Viewer isolation

- Build with `VITE_CALL_LAYOUT_PREVIEW=true` and
  `scripts/windows/tauri-mobile-call-preview.json`.
- The viewer uses `com.trlka.call-preview` and product name `Trlka Call Preview`.
  The ordinary application's single-instance identity and WebView data are
  separate.
- The explicit preview route renders local fixtures and synthetic video frames.
  It does not mount the account application or start real microphone/camera
  capture, signaling or authenticated API calls.
- The native first-launch autostart default is skipped for this preview ID.
  Deep-link schemes and updater endpoints are empty, updater artifacts are
  disabled, and the legacy NSIS installation hook is removed from its config.
- The CI preview builds **only a portable executable**, not an installer. Its
  artifact name begins `Trlka_Call_Preview_`; it cannot be mistaken for the
  ordinary updater installer in the build output.

## Manual workflow

`beta-release.yml` must be dispatched on `preview/web-calls-235` with
`mobile_call_preview=true` and `include_macos=false`. An early validation step
rejects the preview flag outside a manually dispatched preview branch.
The publishing job requires a tag and explicitly rejects the preview flag.
No release tag, GitHub release, updater manifest, live server or site is created
by this workflow invocation.

Version `0.4.0-beta.235` is consistent across the repository package, desktop
package, Rust manifest/lock and both Tauri configurations. The merged preview
configuration was checked against the installed Tauri CLI schema; the workflow
YAML parses and its no-publish conditions were inspected before dispatch.

## Verified final preview

- Source: `923b92de510ae56ddd579a719449bf4fa44f8fdb`.
- Successful CI: <https://github.com/GeraMall/FreeTalk/actions/runs/46265556572>.
  The Windows job passed; macOS and publication jobs were skipped.
- Portable file:
  `outputs/mobile-calls-235/windows-final-923b92d/Trlka_Call_Preview_0.4.0-beta.235_portable_x64.exe`.
  Size: 74,475,520 bytes. PE product: `Trlka Call Preview`;
  product/file version: `0.4.0-beta.235`.
- SHA-256:
  `99a0d765cdbdcfce6a955c8d9acc7f2fc225e26d6794e7abfc0147f98d097513`.
  Machine-readable provenance is beside the executable in `verification.json`.
- Exact CI `pnpm check` passed formatting, lint, type checking and 865 JS tests:
  desktop 566, API 155, protocol 81, signaling 46, Cloudflare signaling 15,
  admin 2. Native Windows release compilation and artifact upload passed.
- The normal production frontend/workspace build passed locally. Its ordinary
  bundle was checked to exclude fixture controls, synthetic video and the
  preview frame route. The viewer build explicitly includes those fixtures.

Browser visual/interaction checks cover phone portrait and landscape, voice,
waiting peer avatar, participant list, full video, PiP drag/tap and camera-off
fallback, plus opening the related chat without ending media. The final pass
uses compact circular controls with labels below and a clear Chat pill. Dark
voice and light-theme video controls/labels were inspected; the final browser
pass reported zero console errors. Representative final captures are
`output/playwright/mobile-circles-voice.png`,
`output/playwright/mobile-circles-video-final.png` and
`output/playwright/mobile-circles-landscape-final.png`.

The earlier `86930db` artifact is an intermediate build before the latest mobile
control design. It is retained separately and is not the final delivery.

An automatic approval review rejected the local hidden Windows preview launch
and runtime smoke check, reporting only `blocked by policy`. The command did not
run and was not retried through another route. Therefore the executable's
packaging/version/hash and CI build are verified, while its native WebView
runtime/iframe rendering on this machine remains unverified. Browser evidence
does not replace that native launch check.

## Native-app work and boundaries

The Android/iOS apps are separate from this Windows mobile-web viewer. Their
latest changes include the native Chat label, shared primary/header controls,
settings and composer polish, theme-aware Android Home/recent/Friends/History
cards, and the direct-call avatar/list/full-video/PiP behavior. Native results
are recorded in
`D:/DevCache/trlka-mobile-calls-235/docs/MOBILE_REGRESSION_AUDIT_235.md`
and the Apple platform report.

There is also actual browser → native Android media evidence in
`output/playwright/android-browser-interop-result.txt`: an eventual connected
relay path, bidirectional audio RTP, and three fresh camera tracks decoded by
Android with cumulative frame counts 6 / 14 / 22 and cleared remote camera state
between stops. This short functional test uses small synthetic frames; it is
not a 2K/performance benchmark or a substitute for physical-phone carrier tests.

No public release, updater feed, API/signaling service or live site was changed
by preparing this preview. No general store or production readiness claim is
made by these checks.
