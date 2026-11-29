"""Verify a device IPA without Apple's SDK; also runs on Windows after download."""
import hashlib
import json
import plistlib
import re
import stat
import struct
import sys
import zipfile
from pathlib import Path, PurePosixPath


def verify(path):
    with zipfile.ZipFile(path) as archive:
        names = archive.namelist()
        if len(names) != len(set(names)):
            raise ValueError("Duplicate ZIP entries")
        for name in names:
            relative = PurePosixPath(name)
            if relative.is_absolute() or ".." in relative.parts or "\\" in name:
                raise ValueError("Unsafe ZIP entry")
            if not name.startswith("Payload/"):
                raise ValueError("IPA must contain only Payload/")
        roots = {name.split("/")[1] for name in names if len(name.split("/")) > 1 and name.split("/")[1]}
        if roots != {"TRLKA.app"}:
            raise ValueError("Expected exactly Payload/TRLKA.app")
        prefix = "Payload/TRLKA.app/"
        info = plistlib.loads(archive.read(prefix + "Info.plist"))
        assert info["CFBundleIdentifier"] == "com.trlka.ios", "Unexpected bundle identifier"
        assert info["CFBundlePackageType"] == "APPL", "Not an application"
        assert info["CFBundleSupportedPlatforms"] == ["iPhoneOS"], "Not a device build"
        assert set(info["UIDeviceFamily"]) == {1, 2}, "Expected iPhone and iPad support"
        assert info["MinimumOSVersion"] == "17.0", "Unexpected minimum iOS"
        assert info["TRLKAAPIBaseURL"] == "https://freetalk.185-225-201-129.sslip.io/api", "Unexpected API origin"
        if int(info["CFBundleVersion"]) >= 237:
            assert info.get("TRLKAAPNSEnvironment") in ("development", "production"), "Missing APNs environment intent"
            assert info.get("TRLKAAPNSTopic") == info["CFBundleIdentifier"] + ".voip", "VoIP topic mismatch"
            assert {"audio", "voip"}.issubset(info.get("UIBackgroundModes", [])), "Missing VoIP background mode"
        assert not info.get("NSAppTransportSecurity", {}).get("NSAllowsArbitraryLoads"), "Unsafe ATS configuration"
        executable = info["CFBundleExecutable"]
        assert "/" not in executable and executable not in ("", ".", "..")
        entry = archive.getinfo(prefix + executable)
        assert (entry.external_attr >> 16) & stat.S_IXUSR, "Executable permission missing"
        binary = archive.read(entry)
        assert b"--ui-preview" not in binary and b"preview-refresh" not in binary, "Debug preview fixtures leaked into release"
        magic, cpu, _, filetype, commands, command_bytes, _, _ = struct.unpack_from("<8I", binary)
        assert magic == 0xFEEDFACF and cpu == 0x0100000C and filetype == 2, "Expected arm64 Mach-O executable"
        position = 32
        platforms = []
        sdk_versions = []
        assert position + command_bytes <= len(binary), "Truncated commands"
        for _ in range(commands):
            command, size = struct.unpack_from("<II", binary, position)
            assert size >= 8 and position + size <= 32 + command_bytes, "Invalid load command"
            if command == 0x32:  # LC_BUILD_VERSION
                platforms.append(struct.unpack_from("<I", binary, position + 8)[0])
                sdk_versions.append(struct.unpack_from("<I", binary, position + 16)[0])
            if command in (0x21, 0x2C):  # LC_ENCRYPTION_INFO[_64]
                assert struct.unpack_from("<I", binary, position + 16)[0] == 0, "Encrypted executable"
            position += size
        assert platforms == [2], "Expected iOS platform, not Simulator or Mac Catalyst"
        if int(info["CFBundleVersion"]) >= 231:
            assert len(sdk_versions) == 1 and sdk_versions[0] >> 16 >= 26, "App Store upload requires the iOS 26 SDK or later"
            privacy = plistlib.loads(archive.read(prefix + "PrivacyInfo.xcprivacy"))
            assert any(
                item["NSPrivacyAccessedAPIType"] == "NSPrivacyAccessedAPICategoryUserDefaults"
                and "CA92.1" in item["NSPrivacyAccessedAPITypeReasons"]
                for item in privacy["NSPrivacyAccessedAPITypes"]
            ), "Missing app preferences privacy declaration"
        assert position == 32 + command_bytes, "Load command size mismatch"
        assert prefix + "embedded.mobileprovision" not in names, "Unexpected provisioning profile"
        assert not any(name.endswith((".p12", ".p8", ".pem", ".key")) for name in names), "Unexpected signing material"
        assert not any(name.endswith(".dylib") and ("debug" in name or "preview" in name) for name in names), "Debug library in release IPA"
        framework = prefix + "Frameworks/WebRTC.framework/WebRTC"
        if int(info["CFBundleVersion"]) >= 228:
            tablet = prefix + "tablet/"
            html = archive.read(tablet + "android-tablet.html").decode()
            for asset in re.findall(r'(?:src|href)="\./([^"]+)"', html):
                assert tablet + asset in names, f"Missing tablet asset {asset}"
            assert 'type="module"' not in html and 'defer src="./assets/' in html, "Missing local game script"
            assert all(tablet + "sounds/" + sound in names for sound in ("poker/deal.wav", "monopoly/roll.wav"))
        if info["CFBundleShortVersionString"] != "0.1.0":
            assert framework in names, "Missing native WebRTC framework"
            native = archive.read(framework)
            fat_magic, count = struct.unpack_from(">II", native)
            if fat_magic == 0xCAFEBABE:
                assert count == 1, "Unexpected additional SDK architecture"
                sdk_cpu, _, offset, size, _ = struct.unpack_from(">5I", native, 8)
                assert sdk_cpu == 0x0100000C and offset + size <= len(native), "Wrong native SDK slice"
                native = native[offset:offset + size]
            sdk_magic, sdk_cpu = struct.unpack_from("<II", native)
            assert sdk_magic == 0xFEEDFACF and sdk_cpu == 0x0100000C, "Wrong native SDK architecture"
            assert info.get("NSMicrophoneUsageDescription") and info.get("NSCameraUsageDescription"), "Missing media privacy descriptions"
            assert "audio" in info.get("UIBackgroundModes", []), "Missing background audio mode"
            assert prefix + "ThirdParty-WebRTC.txt" in names, "Missing WebRTC license attribution"
        bad = archive.testzip()
        assert bad is None, f"ZIP CRC failure: {bad}"
        return {
            "file": Path(path).name,
            "bundleID": info["CFBundleIdentifier"],
            "version": info["CFBundleShortVersionString"],
            "build": info["CFBundleVersion"],
            "minimumIOS": info["MinimumOSVersion"],
            "architecture": "arm64",
            "platform": "iOS device",
            "signing": "Unsigned; requires personal signing before installation",
            "sizeBytes": Path(path).stat().st_size,
            "sha256": hashlib.sha256(Path(path).read_bytes()).hexdigest(),
        }


if __name__ == "__main__":
    print(json.dumps(verify(sys.argv[1]), indent=2, ensure_ascii=False))
