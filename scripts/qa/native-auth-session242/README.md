# Native session regression harness

Run from the repository root:

```sh
cargo test --locked --manifest-path scripts/qa/native-auth-session242/Cargo.toml
```

The harness imports the current production `native_auth.rs` and its regressions.
It uses only synthetic credentials, a memory vault, and local fake HTTP transports.
It does not read the user's keychain, send network requests, or launch TRLKA.

The build script also extracts the actual macOS Keychain adapter control flow from
`secure_session.rs` into its build output. Only this test copy has its framework
link attributes removed, allowing fake C ABI functions to supply locked, denied,
cancelled, missing-item, and failed-write/delete results. The production adapter
and its OS permissions remain unchanged. The tests verify that errors preserve
the existing item and cannot be misreported as an absent or deleted credential.

This harness does not replace a production Tauri build on each target. The macOS
native QA workflow separately compiles the real Swift/framework/Tauri ABI.
