#!/bin/bash
# Package a device build with the provisioning profile decoded by the archive step
# (supports both ad hoc and App Store / TestFlight distribution profiles)
set -euo pipefail
bundle=$1
stage=$2
id=$3
version=$4
build=$5
ipa=$6
product_name="Lexy"
app="$stage/Payload/${product_name}.app"
mkdir -p "$stage/Payload"
ditto "$bundle" "$app"
plist="$app/Info.plist"
current_exec=$(plutil -extract CFBundleExecutable raw "$plist")
if [ "$current_exec" != "$product_name" ] && [ -f "$app/$current_exec" ]; then
  mv "$app/$current_exec" "$app/$product_name"
fi
plutil -replace CFBundleExecutable -string "$product_name" "$plist"
plutil -replace CFBundleIdentifier -string "$id" "$plist"
plutil -replace BGTaskSchedulerPermittedIdentifiers -json "[\"$id.refresh\"]" "$plist"
plutil -replace CFBundleName -string "$product_name" "$plist"
plutil -replace CFBundleShortVersionString -string "$version" "$plist"
plutil -replace CFBundleVersion -string "$build" "$plist"
plutil -replace ITSAppUsesNonExemptEncryption -bool NO "$plist"
plutil -replace LSRequiresIPhoneOS -bool YES "$plist"
plutil -replace CFBundleSupportedPlatforms -json '["iPhoneOS"]' "$plist"
plutil -replace UIRequiredDeviceCapabilities -json '["arm64"]' "$plist"
plutil -replace UISupportedInterfaceOrientations -json '["UIInterfaceOrientationPortrait","UIInterfaceOrientationLandscapeLeft","UIInterfaceOrientationLandscapeRight"]' "$plist"

sdk_version=$(xcrun --sdk iphoneos --show-sdk-version)
sdk_build=$(xcrun --sdk iphoneos --show-sdk-build-version)
xcode_plist="$(xcode-select -p)/../Info.plist"
dt_xcode=$(plutil -extract DTXcode raw "$xcode_plist")
dt_xcode_build=$(plutil -extract DTXcodeBuild raw "$xcode_plist")
host_build=$(sw_vers -buildVersion)
plutil -replace DTCompiler -string "com.apple.compilers.llvm.clang.1_0" "$plist"
plutil -replace DTPlatformName -string "iphoneos" "$plist"
plutil -replace DTPlatformVersion -string "$sdk_version" "$plist"
plutil -replace DTPlatformBuild -string "$sdk_build" "$plist"
plutil -replace DTSDKName -string "iphoneos$sdk_version" "$plist"
plutil -replace DTSDKBuild -string "$sdk_build" "$plist"
plutil -replace DTXcode -string "$dt_xcode" "$plist"
plutil -replace DTXcodeBuild -string "$dt_xcode_build" "$plist"
plutil -replace BuildMachineOSBuild -string "$host_build" "$plist"

profile="$stage/profile.plist"
identifier=$(plutil -extract Entitlements.application-identifier raw "$profile")
prefix=$(plutil -extract ApplicationIdentifierPrefix.0 raw "$profile")
team=$(plutil -extract TeamIdentifier.0 raw "$profile")
if [ "$identifier" != "$prefix.$id" ]; then
  echo "The provisioning profile does not match $id. Select the Lexy provisioning profile." >&2
  exit 1
fi
rights="$stage/entitlements.plist"
plutil -create xml1 "$rights"
plutil -insert application-identifier -string "$identifier" "$rights"
plutil -insert 'com\.apple\.developer\.team-identifier' -string "$team" "$rights"
plutil -insert keychain-access-groups -array "$rights"
plutil -insert keychain-access-groups.0 -string "$identifier" "$rights"
beta_reports=$(plutil -extract Entitlements.beta-reports-active raw "$profile" 2>/dev/null || true)
timestamp_flag="--timestamp=none"
if [ "$beta_reports" = "true" ] || [ "$beta_reports" = "1" ]; then
  plutil -insert beta-reports-active -bool YES "$rights"
  timestamp_flag="--timestamp"
fi
cp "$EXACT_PROFILE" "$app/embedded.mobileprovision"
codesign --force --sign "$EXACT_IDENTITY" "$timestamp_flag" --entitlements "$rights" "$app"
codesign --verify --deep --strict "$app"
ditto -c -k --keepParent "$stage/Payload" "$ipa"
