use std::{env, fs, path::PathBuf};

fn main() {
    let root = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap()).join("../../..");
    let source_path = root.join("apps/desktop/src-tauri/src/secure_session.rs");
    println!("cargo:rerun-if-changed={}", source_path.display());
    let source = fs::read_to_string(source_path)
        .unwrap()
        .replace("\r\n", "\n");
    let start = "#[cfg(target_os = \"macos\")]\nmod platform {";
    let end =
        "#[cfg(not(any(target_os = \"windows\", target_os = \"macos\", target_os = \"android\")))]";
    assert_eq!(
        source.matches(start).count(),
        1,
        "expected one production Mac adapter"
    );
    let tail = source.split_once(start).unwrap().1;
    let adapter = tail.split_once(end).unwrap().0;
    let mut adapter = format!("mod platform {{{adapter}");
    // Compile the actual adapter control flow against the test C ABI stubs below.
    // This generated copy never links Security/CoreFoundation or opens the OS vault.
    for framework in ["Security", "CoreFoundation"] {
        let link = format!("#[link(name = \"{framework}\", kind = \"framework\")]");
        assert_eq!(
            adapter.matches(&link).count(),
            1,
            "unexpected framework links"
        );
        adapter = adapter.replace(&link, "");
    }
    // Isolate fake symbols even on macOS; never interpose real framework functions.
    for symbol in [
        "SecKeychainFindGenericPassword",
        "SecKeychainAddGenericPassword",
        "SecKeychainItemModifyAttributesAndData",
        "SecKeychainItemFreeContent",
        "SecKeychainItemDelete",
        "CFRelease",
    ] {
        adapter = adapter.replace(symbol, &format!("TrlkaSessionTest_{symbol}"));
    }
    let output = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("mocked_macos_keychain.rs");
    fs::write(output, adapter).unwrap();
}
