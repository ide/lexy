#!/bin/bash
# Build the Exact app as a signed ad hoc IPA on macOS
# EAS runs one phase per step in .eas/build/exact.yml.
#
# Share phase settings through $WORK/.exact-ci/env.sh because EAS uses a fresh shell
# for each step. EXACT_IDENTITY and EXACT_PROFILE supply signing credentials;
# EXACT_CI_VERSION and EXACT_CI_BUILD_NUMBER override the version.
set -euo pipefail

REPO=$(cd "$(dirname "$0")/../.." && pwd)
WORK=$(dirname "$REPO")
STATE=$WORK/.exact-ci
APP=$REPO/exact/lexy
# shellcheck source=pins.sh
. "$REPO/exact/ci/pins.sh"
EXACT=$STATE/exact3-$EXACT_COMMIT
mkdir -p "$STATE"
touch "$STATE/env.sh"
# shellcheck disable=SC1091
. "$STATE/env.sh"

log() { printf '\n== exact/ci: %s\n' "$*" >&2; }
die() { printf 'exact/ci: %s\n' "$*" >&2; exit 1; }
remember() { printf '%s\n' "$@" >> "$STATE/env.sh"; }
# Publish step outputs to EAS and print them for local runs
output() { if command -v set-output >/dev/null 2>&1; then set-output "$1" "$2"; fi; printf '%s=%s\n' "$1" "$2"; }
# Run Bun from outside the checkout: inside it, Bun reads the Expo app's root tsconfig and
# warns that it does not support `moduleSuffixes`
exact_bun() { (cd "$STATE" && bun "$@"); }

toolchain() {
  log "Bun $BUN_VERSION"
  if [ "$(bun --version 2>/dev/null || true)" != "$BUN_VERSION" ]; then
    curl -fsSL https://bun.sh/install | bash -s "bun-v$BUN_VERSION" >&2
    export PATH="$HOME/.bun/bin:$PATH"
    remember "export PATH=\"\$HOME/.bun/bin:\$PATH\""
  fi
  [ "$(bun --version)" = "$BUN_VERSION" ] || die "bun is $(bun --version), want $BUN_VERSION"

  local rust
  rust=$(sed -n 's/^channel = "\(.*\)"$/\1/p' "$APP/rust-toolchain.toml")
  log "Rust $rust"
  if ! command -v rustup >/dev/null 2>&1; then
    curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs |
      sh -s -- -y -q --profile minimal --default-toolchain none --no-modify-path > /dev/null
    export PATH="$HOME/.cargo/bin:$PATH"
    remember "export PATH=\"\$HOME/.cargo/bin:\$PATH\""
  fi
  # Everything both rust-toolchain.toml files list, plus the device target.
  rustup toolchain install "$rust" --profile minimal --component rustfmt,clippy \
    --target aarch64-apple-ios,wasm32-unknown-unknown >&2

  log "Xcode"
  xcodebuild -version >&2
  # The SVG filter kernels need the Metal toolchain, a separate download since Xcode 26.
}

deps() {
  log "Exact3 $EXACT_COMMIT"
  if [ ! -d "$EXACT/.git" ]; then
    git init -q "$EXACT"
  fi
  if [ "$(git -C "$EXACT" rev-parse HEAD 2>/dev/null || true)" != "$EXACT_COMMIT" ]; then
    git -C "$EXACT" fetch -q --depth 1 "$EXACT_REPO" "$EXACT_COMMIT"
    git -C "$EXACT" checkout -q --detach FETCH_HEAD
  fi
  local tools=$STATE/ts-tools
  mkdir -p "$tools/bin"
  npm install --prefix "$tools" --ignore-scripts --no-audit --no-fund --no-save \
    @esbuild/darwin-arm64@0.28.2 @typescript/typescript-darwin-arm64@7.0.2 >&2
  ln -sfn ../node_modules/@esbuild/darwin-arm64/bin/esbuild "$tools/bin/esbuild"
  ln -sfn node_modules/@typescript/typescript-darwin-arm64/lib "$tools/lib"
  ln -sfn "$EXACT/target/debug/exact-ts-build" "$tools/bin/exact-ts-build"
  printf 'export EXACT3=%q\nexport EXACT_TS_TOOLS_DIR=%q\n' "$EXACT" "$tools" >> "$STATE/env.sh"
  remember 'export CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0'
  . "$STATE/env.sh"
  (cd "$EXACT" && cargo build --locked --bin exact-ts-build --bin contract --bin exact-apple-tool >&2)
  (cd "$REPO" && pnpm install --frozen-lockfile >&2)
}

signing() {
  local creds=${1:-}
  [ -f "$creds" ] || die "signing needs the credentials JSON (eas.job.secrets.buildCredentials)"
  log "signing"
  exact_bun "$REPO/exact/ci/signing.mjs" "$creds" "$STATE" >> "$STATE/env.sh"
  rm -f "$creds"
}

archive() {
  : "${EXACT_IDENTITY:?no EXACT_IDENTITY: run the signing phase or set it}"
  : "${EXACT_PROFILE:?no EXACT_PROFILE: run the signing phase or set it}"
  local id=${EXACT_CI_APP_ID:-app.ide.lexy}
  : "${EXACT3:?run the deps phase to prepare the pinned Exact3 checkout}"
  local version build exact_version
  version=${EXACT_CI_VERSION:-$(exact_bun -e '
    const v = JSON.parse(await Bun.file("'"$REPO"'/app.json").text()).expo.version.split(".").map(Number);
    while (v.length < 3) v.push(0); v[2] += 1; console.log(v.join("."));')}
  build=${EXACT_CI_BUILD_NUMBER:-}
  if [ -z "$build" ] || [ "$build" = undefined ]; then build=$(date -u +%Y%m%d%H%M); fi
  exact_version=$(sed -n 's/^version = "\(.*\)"$/\1/p' "$EXACT/Cargo.toml" | head -1)
  log "version $version ($build), Exact3 $exact_version (${EXACT_COMMIT:0:8})"
  # Put the checked-in version file back when the phase ends, so a local build leaves the tree clean
  cp "$APP/exact-version.contract" "$STATE/exact-version.contract"
  trap 'mv "$STATE/exact-version.contract" "$APP/exact-version.contract"' EXIT
  cat > "$APP/exact-version.contract" <<EOF
// Generated at build: this build's version and the Exact framework it was made with.
fn appVersion() -> string = "$version ($build)"
fn exactVersion() -> string = "$exact_version (${EXACT_COMMIT:0:8})"
EOF

  local ipa=$APP/dist/Lexy.ipa
  mkdir -p "$APP/dist"
  local bundle stage
  bundle=$(exact_bun "$APP/exact.mjs" device)
  [ -f "$bundle/Info.plist" ] || die "Device build did not produce an app. Check the Exact3 build log."
  stage=$(mktemp -d "$STATE/archive.XXXXXX")
  security cms -D -i "$EXACT_PROFILE" -o "$stage/profile.plist"
  bash "$REPO/exact/ci/package.sh" "$bundle" "$stage" "$id" "$version" "$build" "$stage/Lexy.ipa"
  mv "$stage/Lexy.ipa" "$ipa"
  [ -f "$ipa" ] || die "no $ipa"

  local check
  check=$(mktemp -d "${TMPDIR:-/tmp}/exact-ipa.XXXXXX")
  unzip -q "$ipa" -d "$check"
  local plist
  plist=$(ls -d "$check"/Payload/*.app)/Info.plist
  log "$(basename "$ipa"): $(du -h "$ipa" | cut -f1), $(plutil -extract CFBundleIdentifier raw "$plist") $(plutil -extract CFBundleShortVersionString raw "$plist") ($(plutil -extract CFBundleVersion raw "$plist"))"
  codesign --verify --deep --strict "$(dirname "$plist")" >&2
  codesign -dv "$(dirname "$plist")" 2>&1 | grep -E '^(Identifier|Authority|TeamIdentifier)=' | head -3 >&2 || true
  /usr/bin/find "$check" "$stage" -depth -delete
  output ipa "$ipa"
  output version "$version"
  output build_number "$build"
}

cleanup() {
  [ -n "${EXACT_CI_KEYCHAIN:-}" ] || return 0
  security delete-keychain "$EXACT_CI_KEYCHAIN" 2>/dev/null || true
}

phase=${1:-}
shift || true
case "$phase" in
  toolchain|deps|signing|archive|cleanup) "$phase" "$@" ;;
  *) die "usage: exact/ci/ios.sh <toolchain|deps|signing <creds.json>|archive|cleanup>" ;;
esac
