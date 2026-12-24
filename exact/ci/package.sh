#!/bin/bash
# usage: package.sh BUNDLE STAGE APP_ID VERSION BUILD
# Make STAGE/Lexy.ipa from a device build, signed as EXACT_IDENTITY with EXACT_PROFILE. The archive phase has decoded that
# profile, for ad hoc or App Store distribution, into STAGE/profile.plist.
set -euo pipefail
bundle=$1 stage=$2 id=$3 version=$4 build=$5
app=$stage/Payload/Lexy.app
rights=$stage/entitlements.plist

profile() { plutil -extract "$1" raw "$stage/profile.plist"; }
set_info() { plutil -replace "$1" "$2" "$3" "$app/Info.plist"; }

identifier=$(profile Entitlements.application-identifier)
if [ "$identifier" != "$(profile ApplicationIdentifierPrefix.0).$id" ]; then
  echo "The provisioning profile does not match $id. Select the Lexy provisioning profile." >&2
  exit 1
fi

mkdir -p "$stage/Payload"
ditto "$bundle" "$app"
cp "$EXACT_PROFILE" "$app/embedded.mobileprovision"
set_info CFBundleIdentifier -string "$id"
set_info BGTaskSchedulerPermittedIdentifiers -json "[\"$id.refresh\"]"
set_info CFBundleShortVersionString -string "$version"
set_info CFBundleVersion -string "$build"
set_info ITSAppUsesNonExemptEncryption -bool NO
# What Xcode writes into an app and App Store Connect checks
sdk_version=$(xcrun --sdk iphoneos --show-sdk-version)
sdk_build=$(xcrun --sdk iphoneos --show-sdk-build-version)
xcode=$(xcode-select -p)/../Info.plist
set_info LSRequiresIPhoneOS -bool YES
set_info CFBundleSupportedPlatforms -json '["iPhoneOS"]'
set_info UIRequiredDeviceCapabilities -json '["arm64"]'
set_info DTCompiler -string com.apple.compilers.llvm.clang.1_0
set_info DTPlatformName -string iphoneos
set_info DTPlatformVersion -string "$sdk_version"
set_info DTPlatformBuild -string "$sdk_build"
set_info DTSDKName -string "iphoneos$sdk_version"
set_info DTSDKBuild -string "$sdk_build"
set_info DTXcode -string "$(plutil -extract DTXcode raw "$xcode")"
set_info DTXcodeBuild -string "$(plutil -extract DTXcodeBuild raw "$xcode")"
set_info BuildMachineOSBuild -string "$(sw_vers -buildVersion)"

plutil -create xml1 "$rights"
plutil -insert application-identifier -string "$identifier" "$rights"
plutil -insert 'com\.apple\.developer\.team-identifier' -string "$(profile TeamIdentifier.0)" "$rights"
plutil -insert keychain-access-groups -array "$rights"
plutil -insert keychain-access-groups.0 -string "$identifier" "$rights"
timestamp=--timestamp=none
# App Store profiles alone have this right, and an app for the store is signed with Apple's time
if [ "$(profile Entitlements.beta-reports-active 2>/dev/null || true)" = true ]; then
  plutil -insert beta-reports-active -bool YES "$rights"
  timestamp=--timestamp
fi
codesign --force --sign "$EXACT_IDENTITY" "$timestamp" --entitlements "$rights" "$app"
ditto -c -k --keepParent "$stage/Payload" "$stage/Lexy.ipa"
