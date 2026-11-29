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

## Checks before delivery

Record the final source commit, CI run, portable SHA-256 and PE version here
after the exact preview run. The UI must be checked at phone portrait and
landscape sizes, including voice, waiting, video/PiP drag and tap, camera-off,
group joins and chat access. The viewer verifies layout only; actual native
Android/iOS media and network results belong to their separate mobile reports.
