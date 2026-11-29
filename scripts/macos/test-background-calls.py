#!/usr/bin/env python3
"""Run the production Swift call bridge in an isolated hidden macOS test bundle.

This does not simulate a locked screen or claim a public app/package end-to-end
test. Rust transport coverage belongs to cargo tests in the same CI job.
"""

import argparse
import hashlib
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile
import time


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=Path("outputs/macos/background-calls"))
    args = parser.parse_args()
    if sys.platform != "darwin":
        parser.error("This test requires macOS AppKit, UserNotifications and CoreAudio")
    root = Path(__file__).resolve().parents[2]
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix="native-call-", dir=output))
    bundle = work / "TrlkaNativeCallTests.app"
    contents = bundle / "Contents"
    executable = contents / "MacOS" / "native-call-tests"
    resources = contents / "Resources"
    executable.parent.mkdir(parents=True)
    resources.mkdir(parents=True)
    source = root / "apps/desktop/src-tauri/native/MacosCallNotifications.swift"
    harness = root / "scripts/macos/BackgroundCallsHarness.swift"
    ringtone = root / "apps/desktop/public/sounds/incoming-call.wav"
    for path in (source, harness, ringtone):
        if not path.is_file():
            raise RuntimeError(f"Required test input missing: {path}")
    shutil.copy2(ringtone, resources / ringtone.name)
    # swiftc permits top-level executable code in main.swift when compiling
    # multiple source files. Keep the original committed harness unmodified.
    main_swift = work / "main.swift"
    shutil.copy2(harness, main_swift)
    with (contents / "Info.plist").open("wb") as stream:
        plistlib.dump({
            "CFBundleIdentifier": "io.freetalk.native-call-tests",
            "CFBundleExecutable": executable.name,
            "CFBundleName": "TRLKA native call tests",
            "CFBundlePackageType": "APPL",
            "CFBundleVersion": "1",
            "CFBundleShortVersionString": "1.0",
            "LSUIElement": True,
            "NSHighResolutionCapable": True,
        }, stream)
    compile_command = [
        "xcrun", "swiftc", "-swift-version", "5", "-D", "TRLKA_BACKGROUND_TEST",
        str(source), str(main_swift), "-o", str(executable),
        "-Xlinker", "-export_dynamic",
        "-framework", "AppKit", "-framework", "Foundation",
        "-framework", "UserNotifications", "-framework", "CoreAudio",
    ]
    started = time.monotonic()
    with (output / "swift-compile.log").open("w") as log:
        subprocess.run(compile_command, cwd=root, stdout=log, stderr=subprocess.STDOUT, check=True, timeout=180)
    subprocess.run(["codesign", "--force", "--sign", "-", str(bundle)], check=True, timeout=30)
    evidence = output / "swift-native-report.json"
    environment = os.environ.copy()
    environment["FREETALK_WEBVIEW_DATA_DIR"] = str(work / "isolated-webview")
    with (output / "swift-runtime.log").open("w") as log:
        result = subprocess.run([str(executable), str(evidence)], cwd=work, env=environment,
                                stdout=log, stderr=subprocess.STDOUT, timeout=60)
    metadata = {
        "sourceSha256": digest(source), "harnessSha256": digest(harness),
        "ringtoneSha256": digest(ringtone), "executableSha256": digest(executable),
        "testBundle": str(bundle), "elapsedSeconds": round(time.monotonic() - started, 3),
        "exitCode": result.returncode,
        "productionProbeCompiled": False,
        "limitations": ["No physical screen lock", "No permission prompt was automated",
                        "No APNs or production account traffic", "No public packaged app claim"],
    }
    (output / "harness-build.json").write_text(json.dumps(metadata, indent=2) + "\n", encoding="utf-8")
    if evidence.is_file():
        report = json.loads(evidence.read_text(encoding="utf-8"))
        print(json.dumps({"status": report.get("status"), "checks": report.get("checks"),
                          "notificationAuthorization": report.get("notificationAuthorization"),
                          "defaultAudioOutputAvailable": report.get("defaultAudioOutputAvailable")}, indent=2))
        if report.get("status") != "passed":
            raise RuntimeError(f"Native bridge test failed; inspect {evidence}")
    else:
        raise RuntimeError(f"Native bridge did not produce evidence; inspect {output / 'swift-runtime.log'}")
    if result.returncode:
        raise RuntimeError(f"Native bridge exited with status {result.returncode}")


if __name__ == "__main__":
    main()
