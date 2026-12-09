//! Pure regressions: production coordinator with fake transport/vault, and production
//! macOS adapter control flow with fake C ABI symbols. No network or OS vault access.
#![allow(dead_code)]

#[path = "../../../../apps/desktop/src-tauri/src/native_auth.rs"]
mod native_auth;

#[cfg(test)]
mod keychain_tests;
