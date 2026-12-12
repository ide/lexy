#!/bin/bash
# Package a device build with the ad hoc profile decoded by the archive step
set -euo pipefail
bundle=$1
stage=$2
id=$3
version=$4
build=$5
ipa=$6
app="$stage/Payload/Lexy.app"
mkdir -p "$stage/Payload"
ditto "$bundle" "$app"
plist="$app/Info.plist"
plutil -replace CFBundleIdentifier -string "$id" "$plist"
plutil -replace CFBundleName -string Lexy "$plist"
plutil -replace CFBundleShortVersionString -string "$version" "$plist"
plutil -replace CFBundleVersion -string "$build" "$plist"

icons="$stage/Assets.xcassets/AppIcon.appiconset"
mkdir -p "$icons"
cp "$(dirname "$0")/../lexy/assets/icon.png" "$icons/icon.png"
cat > "$icons/Contents.json" <<'JSON'
{"images":[{"filename":"icon.png","idiom":"universal","platform":"ios","size":"1024x1024"}],"info":{"author":"xcode","version":1}}
JSON
# Show actool's results plist only when it fails
xcrun actool "$stage/Assets.xcassets" --platform iphoneos --minimum-deployment-target 16.0 \
  --target-device iphone --target-device ipad --app-icon AppIcon --compile "$app" \
  --output-partial-info-plist "$stage/icons.plist" > "$stage/actool.plist" ||
  { cat "$stage/actool.plist" >&2; exit 1; }
/usr/libexec/PlistBuddy -c "Merge '$stage/icons.plist'" "$plist"

profile="$stage/profile.plist"
identifier=$(plutil -extract Entitlements.application-identifier raw "$profile")
prefix=$(plutil -extract ApplicationIdentifierPrefix.0 raw "$profile")
team=$(plutil -extract TeamIdentifier.0 raw "$profile")
if [ "$identifier" != "$prefix.$id" ]; then
  echo "The provisioning profile does not match $id. Select the Lexy ad hoc profile." >&2
  exit 1
fi
rights="$stage/entitlements.plist"
plutil -create xml1 "$rights"
plutil -insert application-identifier -string "$identifier" "$rights"
plutil -insert 'com\.apple\.developer\.team-identifier' -string "$team" "$rights"
plutil -insert keychain-access-groups -array "$rights"
plutil -insert keychain-access-groups.0 -string "$identifier" "$rights"
cp "$EXACT_PROFILE" "$app/embedded.mobileprovision"
codesign --force --sign "$EXACT_IDENTITY" --timestamp=none --entitlements "$rights" "$app"
codesign --verify --deep --strict "$app"
ditto -c -k --keepParent "$stage/Payload" "$ipa"
