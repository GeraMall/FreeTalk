#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
[[ "$(uname -s)" == Darwin ]] || { echo 'App Store archives require macOS and Xcode.' >&2; exit 1; }
[[ "${DEVELOPMENT_TEAM:-}" =~ ^[A-Z0-9]{10}$ ]] || { echo 'Set DEVELOPMENT_TEAM to your Apple Developer team ID.' >&2; exit 1; }
sdk="$(xcrun --sdk iphoneos --show-sdk-version)"
[[ "${sdk%%.*}" -ge 26 ]] || { echo 'Select Xcode 26 or later.' >&2; exit 1; }

bash script/prepare_tablet.sh
xcodegen generate --spec project.yml
archive="$PWD/build/TRLKA-AppStore.xcarchive"
[[ ! -e "$archive" ]] || { echo "Archive already exists at $archive." >&2; exit 1; }
xcodebuild -project TRLKA.xcodeproj -scheme TRLKA-iOS -configuration Release \
  -destination 'generic/platform=iOS' -archivePath "$archive" \
  DEVELOPMENT_TEAM="$DEVELOPMENT_TEAM" TRLKA_APNS_ENVIRONMENT="${TRLKA_APNS_ENVIRONMENT:-production}" CODE_SIGN_STYLE=Automatic archive
app="$archive/Products/Applications/TRLKA.app"
codesign --verify --deep --strict "$app"
codesign -d --entitlements :- "$app" > "$PWD/build/signed-ios-entitlements.plist"
python3 - "$app/Info.plist" "$PWD/build/signed-ios-entitlements.plist" <<'PY'
import plistlib, sys
info, entitlements = [plistlib.load(open(path, 'rb')) for path in sys.argv[1:]]
environment = info.get('TRLKAAPNSEnvironment')
assert environment in ('development', 'production'), 'Invalid configured APNs environment'
assert entitlements.get('aps-environment') == environment, 'Signing profile APNs environment differs from the app registration setting; correct TRLKA_APNS_ENVIRONMENT/profile and rebuild'
bundle = info['CFBundleIdentifier']
assert entitlements.get('application-identifier', '').endswith('.' + bundle), 'Provisioned bundle ID mismatch'
assert info.get('TRLKAAPNSTopic') == bundle + '.voip', 'VoIP topic must match the signed bundle ID'
assert {'audio', 'voip'}.issubset(info.get('UIBackgroundModes', [])), 'Required call background modes missing'
print('Signed APNs environment and VoIP topic verified')
PY
test "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Info.plist")" = com.trlka.ios
test -f "$app/PrivacyInfo.xcprivacy"
echo "Signed archive for Xcode Organizer: $archive"
