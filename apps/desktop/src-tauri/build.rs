fn main() {
    tauri_build::build();

    // ScreenCaptureKit links Swift's concurrency runtime as an @rpath library.
    // Tauri only emits a Frameworks rpath when explicit frameworks are bundled,
    // so add both the macOS system Swift location and the conventional app
    // Frameworks location to prevent a pre-launch DYLD crash in packaged apps.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
        let architecture = match std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
            Ok("aarch64") => "arm64",
            Ok("x86_64") => "x86_64",
            _ => panic!("unsupported macOS target"),
        };
        println!("cargo:rerun-if-changed=native/MacosCallNotifications.swift");
        let result = std::process::Command::new("xcrun")
            .args([
                "swiftc",
                "-parse-as-library",
                "-emit-library",
                "-static",
                "-O",
                "-module-name",
                "TrlkaCallNotifications",
                "-target",
                &format!("{architecture}-apple-macosx11.0"),
                "native/MacosCallNotifications.swift",
                "-o",
            ])
            .arg(out.join("libTrlkaCallNotifications.a"))
            .status()
            .expect("Xcode Swift compiler is required for native call notifications");
        assert!(
            result.success(),
            "native macOS call notification bridge failed to compile"
        );
        println!("cargo:rustc-link-search=native={}", out.display());
        println!("cargo:rustc-link-lib=static=TrlkaCallNotifications");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
        println!("cargo:rustc-link-search=native=/usr/lib/swift");
        println!("cargo:rustc-link-lib=dylib=swiftCore");
        println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
        println!("cargo:rustc-link-arg=-Wl,-rpath,@executable_path/../Frameworks");
    }
}
