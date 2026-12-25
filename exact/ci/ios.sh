#!/bin/bash
# Build the Exact app as a signed ad hoc IPA or a simulator archive on macOS, a phase at a time.
# .eas/build/exact.yml and .eas/build/exact-simulator.yml run each phase as a step, and exact/README.md
# has the ones for a local build.
#
# EXACT_IDENTITY and EXACT_PROFILE supply device signing credentials. EXACT_CI_VERSION and
# EXACT_CI_BUILD_NUMBER override the version. Set EXACT_CI_TARGET=simulator (or pass `simulator` to
# cache-keys/prepare) for an iOS simulator build.
set -euo pipefail

REPO=$(cd "$(dirname "$0")/../.." && pwd)
STATE=$(dirname "$REPO")/.exact-ci
APP=$REPO/exact/lexy
CACHE=${EXACT_CI_CACHE_DIR:-$REPO/exact-cache}
TOOLS_CACHE=$CACHE/tools
HOST_TOOLS=(exact-ts-build contract exact-apple-tool)
# shellcheck source=pins.sh
. "$REPO/exact/ci/pins.sh"
# Naming the toolchain keeps rustup from adding the components in rust-toolchain.toml, which a build does not need
RUSTUP_TOOLCHAIN=$(sed -n 's/^channel = "\(.*\)"$/\1/p' "$APP/rust-toolchain.toml")
export RUSTUP_TOOLCHAIN
export CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_DEV_STRIP=symbols CARGO_INCREMENTAL=0
export EXACT3=$STATE/exact3-$EXACT_COMMIT
export EXACT_TS_TOOLS_DIR=$STATE/ts-tools
export EXACT_ARCHIVE_CACHE_DIR=$CACHE/archives EXACT_ARCHIVE_CACHE_SALT=$EXACT_COMMIT
# What a phase finds out for the later ones, as EAS runs each step in a new shell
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
digest() { shasum -a 256 | cut -c1-16; }

# Print the keys of EAS's caches: the host tools by their versions, and the archives by what Exact compiles into them
cache_keys() {
  local target=${1:-${EXACT_CI_TARGET:-device}} tools contracts prefix
  [ "$target" = device ] || [ "$target" = simulator ] || die "unknown target '$target' (expected device or simulator)"
  tools=$(printf '%s\n%s\n' "$EXACT_COMMIT" "$TS_TOOLS_PACKAGES" | digest)
  contracts=$(
    cd "$APP"
    # The same order on every machine
    export LC_ALL=C
    {
      printf 'app.json\0'
      cat app.json
      for file in *.contract; do
        # Every build writes this one
        [ "$file" != exact-version.contract ] || continue
        printf '\0%s\0' "$file"
        cat "$file"
      done
    } | digest
  )
  if [ "$target" = simulator ]; then
    prefix="exact-sim-archive-v1-${EXACT_COMMIT:0:12}-$RUSTUP_TOOLCHAIN-"
  else
    prefix="exact-archive-v1-${EXACT_COMMIT:0:12}-$RUSTUP_TOOLCHAIN-"
  fi
  output tools_key "exact-tools-v2-$RUSTUP_TOOLCHAIN-$tools"
  output archive_key "$prefix$contracts"
  output archive_restore_prefix "$prefix"
}

# Install the toolchains, the pinned Exact3 with its host tools, and the packages of the Expo app, whose config EAS reads
prepare() {
  local target=${1:-${EXACT_CI_TARGET:-device}} rust_target
  case "$target" in
    device) rust_target=aarch64-apple-ios ;;
    simulator) rust_target=aarch64-apple-ios-sim ;;
    *) die "unknown target '$target' (expected device or simulator)" ;;
  esac
  install_bun_and_rustup
  # At once, as each waits for the network. `set -e` ends the phase at a `wait` for one that failed.
  local rust ts_tools packages is_cached=true
  install_rust_toolchain "$rust_target" &
  rust=$!
  install_ts_tools &
  ts_tools=$!
  (cd "$REPO" && pnpm install --frozen-lockfile --prefer-offline >&2) &
  packages=$!
  fetch_exact3
  wait "$ts_tools"
  wait "$rust"
  mkdir -p "$EXACT3/target/debug"
  if [ -f "$TOOLS_CACHE/ts-tools.tar" ]; then
    log "Restoring Exact3 host tools from cache"
    cp "${HOST_TOOLS[@]/#/$TOOLS_CACHE/}" "$EXACT3/target/debug/"
    if [ ! -d "${CARGO_HOME:-$HOME/.cargo}/git/checkouts" ]; then
      log "Fetching Cargo dependencies for $rust_target core"
      (cd "$EXACT3" && cargo fetch --locked --target "$rust_target" >&2)
    fi
  else
    is_cached=false
    log "Building Exact3 host tools"
    (cd "$EXACT3" && cargo build --locked "${HOST_TOOLS[@]/#/--bin=}" >&2)
    mkdir -p "$TOOLS_CACHE"
    cp "${HOST_TOOLS[@]/#/$EXACT3/target/debug/}" "$TOOLS_CACHE/"
    # Written last, so that the cache is whole when it is there
    tar -cf "$TOOLS_CACHE/ts-tools.tar" -C "$EXACT_TS_TOOLS_DIR" .
  fi
  (cd "$EXACT3/target/debug" && chmod +x "${HOST_TOOLS[@]}")
  ln -sfn "$EXACT3/target/debug/exact-ts-build" "$EXACT_TS_TOOLS_DIR/bin/exact-ts-build"
  wait "$packages"
  log "Xcode"
  xcodebuild -version >&2
  if $is_cached; then output save_tools false; else output save_tools true; fi
}

install_bun_and_rustup() {
  log "Bun $BUN_VERSION"
  if [ "$(bun --version 2>/dev/null || true)" != "$BUN_VERSION" ]; then
    curl -fsSL https://bun.sh/install | bash -s "bun-v$BUN_VERSION" >&2
    export PATH="$HOME/.bun/bin:$PATH"
    remember "export PATH=\"\$HOME/.bun/bin:\$PATH\""
  fi
  [ "$(bun --version)" = "$BUN_VERSION" ] || die "bun is $(bun --version), want $BUN_VERSION"
  if ! command -v rustup >/dev/null 2>&1; then
    curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs |
      sh -s -- -y -q --profile minimal --default-toolchain none --no-modify-path > /dev/null
    export PATH="$HOME/.cargo/bin:$PATH"
    remember "export PATH=\"\$HOME/.cargo/bin:\$PATH\""
  fi
}

# Install Rust for the requested Apple target, and for the web, which a build script of exact-apple-tool compiles for
install_rust_toolchain() {
  local rust_target=$1 targets
  log "Rust $RUSTUP_TOOLCHAIN ($rust_target)"
  targets=$(rustup target list --installed --toolchain "$RUSTUP_TOOLCHAIN" 2>/dev/null |
    grep -cxE "${rust_target}|wasm32-unknown-unknown" || true)
  if [ "$targets" != 2 ]; then
    rustup toolchain install "$RUSTUP_TOOLCHAIN" --profile minimal --target "${rust_target},wasm32-unknown-unknown" >&2
  fi
}

fetch_exact3() {
  log "Exact3 $EXACT_COMMIT"
  if [ ! -d "$EXACT3/.git" ]; then
    git init -q "$EXACT3"
  fi
  if [ "$(git -C "$EXACT3" rev-parse HEAD 2>/dev/null || true)" != "$EXACT_COMMIT" ]; then
    git -C "$EXACT3" fetch -q --depth 1 "$EXACT_REPO" "$EXACT_COMMIT"
    git -C "$EXACT3" checkout -q --detach FETCH_HEAD
  fi
}

# Lay out the TypeScript compiler and bundler as Exact looks for them
install_ts_tools() {
  mkdir -p "$EXACT_TS_TOOLS_DIR"
  /usr/bin/find "$EXACT_TS_TOOLS_DIR" -mindepth 1 -delete
  if [ -f "$TOOLS_CACHE/ts-tools.tar" ]; then
    tar -xf "$TOOLS_CACHE/ts-tools.tar" -C "$EXACT_TS_TOOLS_DIR"
  else
    # shellcheck disable=SC2086
    npm install --prefix "$EXACT_TS_TOOLS_DIR" --ignore-scripts --no-audit --no-fund --no-save $TS_TOOLS_PACKAGES >&2
    mkdir "$EXACT_TS_TOOLS_DIR/bin"
    ln -s ../node_modules/@esbuild/darwin-arm64/bin/esbuild "$EXACT_TS_TOOLS_DIR/bin/esbuild"
    ln -s node_modules/@typescript/typescript-darwin-arm64/lib "$EXACT_TS_TOOLS_DIR/lib"
  fi
}

signing() {
  local credentials=${1:-}
  [ -f "$credentials" ] || die "signing needs the credentials JSON (eas.job.secrets.buildCredentials)"
  log "signing"
  exact_bun "$REPO/exact/ci/signing.mjs" "$credentials" "$STATE" >> "$STATE/env.sh"
  rm -f "$credentials"
}

# Write exact-version.contract for this build and install an EXIT trap to restore the checked-in copy
prepare_version_contract() {
  # A patch above the Expo app's version
  VERSION=${EXACT_CI_VERSION:-$(exact_bun -e '
    const [major, minor = 0, patch = 0] = require(process.argv[1]).expo.version.split(".").map(Number);
    console.log([major, minor, patch + 1].join("."));' "$REPO/app.json")}
  BUILD_NUMBER=${EXACT_CI_BUILD_NUMBER:-}
  if [ -z "$BUILD_NUMBER" ] || [ "$BUILD_NUMBER" = undefined ]; then BUILD_NUMBER=$(date -u +%Y%m%d%H%M); fi
  local exact_version
  exact_version=$(sed -n 's/^version = "\(.*\)"$/\1/p' "$EXACT3/Cargo.toml" | head -1)
  log "version $VERSION ($BUILD_NUMBER), Exact3 $exact_version (${EXACT_COMMIT:0:8})"
  # Put the checked-in version file back when the phase ends, so a local build leaves the tree clean
  cp "$APP/exact-version.contract" "$STATE/exact-version.contract"
  trap 'mv "$STATE/exact-version.contract" "$APP/exact-version.contract"' EXIT
  cat > "$APP/exact-version.contract" <<EOF
// Generated at build: this build's version and the Exact framework it was made with.
fn appVersion() -> string = "$VERSION ($BUILD_NUMBER)"
fn exactVersion() -> string = "$exact_version (${EXACT_COMMIT:0:8})"
EOF
}

# Prune older cached archives after a build and record whether a new one was written
update_archive_cache() {
  local before=$1 label=$2
  SAVE_ARCHIVE=false
  if [ "$(cached_archives)" != "$before" ]; then
    # Save only the newest, which this build just made
    cached_archives | tail -n +2 | while read -r old; do rm -f "$old"; done
    SAVE_ARCHIVE=true
    log "Exact3 $label archive cached ($(du -h "$(cached_archives)" | cut -f1))"
  elif [ -n "$before" ]; then
    log "Exact3 $label archive restored from cache"
  fi
}

archive() {
  : "${EXACT_IDENTITY:?no EXACT_IDENTITY: run the signing phase or set it}"
  : "${EXACT_PROFILE:?no EXACT_PROFILE: run the signing phase or set it}"
  [ -d "$EXACT3/.git" ] || die "no pinned Exact3 checkout: run the prepare phase"
  prepare_version_contract

  mkdir -p "$EXACT_ARCHIVE_CACHE_DIR"
  local bundle before
  before=$(cached_archives)
  bundle=$(exact_bun "$APP/exact.mjs" device)
  [ -f "$bundle/Info.plist" ] || die "Device build did not produce an app. Check the Exact3 build log."
  update_archive_cache "$before" "iOS"

  local ipa=$APP/dist/Lexy.ipa stage plist
  stage=$(mktemp -d "$STATE/archive.XXXXXX")
  security cms -D -i "$EXACT_PROFILE" -o "$stage/profile.plist"
  bash "$REPO/exact/ci/package.sh" "$bundle" "$stage" "${EXACT_CI_APP_ID:-app.ide.lexy}" "$VERSION" "$BUILD_NUMBER"
  mkdir -p "$APP/dist"
  mv "$stage/Lexy.ipa" "$ipa"

  # Check what the IPA holds, not what went into it
  unzip -q "$ipa" -d "$stage/check"
  plist=$stage/check/Payload/Lexy.app/Info.plist
  log "Lexy.ipa: $(du -h "$ipa" | cut -f1), $(plutil -extract CFBundleIdentifier raw "$plist") $(plutil -extract CFBundleShortVersionString raw "$plist") ($(plutil -extract CFBundleVersion raw "$plist"))"
  codesign --verify --deep --strict "$(dirname "$plist")" >&2
  codesign -dv "$(dirname "$plist")" 2>&1 | grep -E '^(Identifier|Authority|TeamIdentifier)=' | head -3 >&2 || true
  /usr/bin/find "$stage" -depth -delete
  output ipa "$ipa"
  output version "$VERSION"
  output build_number "$BUILD_NUMBER"
  output save_archive "$SAVE_ARCHIVE"
}

simulator() {
  [ -d "$EXACT3/.git" ] || die "no pinned Exact3 checkout: run the prepare phase"
  prepare_version_contract

  mkdir -p "$EXACT_ARCHIVE_CACHE_DIR"
  local bundle before
  before=$(cached_archives)
  bundle=$(exact_bun "$APP/exact.mjs" ios)
  [ -f "$bundle/Info.plist" ] || die "Simulator build did not produce an app. Check the Exact3 build log."
  update_archive_cache "$before" "iOS simulator"

  local tarball=$APP/dist/Lexy.tar.gz stage plist bundle_name
  bundle_name=$(basename "$bundle")
  mkdir -p "$APP/dist"
  tar -czf "$tarball" -C "$(dirname "$bundle")" "$bundle_name"

  # Check what the archive holds, not what went into it
  stage=$(mktemp -d "$STATE/simulator.XXXXXX")
  tar -xzf "$tarball" -C "$stage"
  plist=$stage/$bundle_name/Info.plist
  [ -f "$plist" ] || die "Simulator archive is missing $bundle_name/Info.plist"
  log "Lexy.tar.gz: $(du -h "$tarball" | cut -f1), $(plutil -extract CFBundleIdentifier raw "$plist")"
  codesign --verify --strict "$stage/$bundle_name" >&2
  /usr/bin/find "$stage" -depth -delete
  output archive "$tarball"
  output version "$VERSION"
  output build_number "$BUILD_NUMBER"
  output save_archive "$SAVE_ARCHIVE"
}

# List the compiled Rust archives that Exact keeps in its cache, newest first
cached_archives() { ls -t "$EXACT_ARCHIVE_CACHE_DIR"/*-libexact_apple_inputs.a 2>/dev/null || true; }

cleanup() {
  [ -n "${EXACT_CI_KEYCHAIN:-}" ] || return 0
  security delete-keychain "$EXACT_CI_KEYCHAIN" 2>/dev/null || true
}

phase=${1:-}
shift || true
case "$phase" in
  cache-keys) cache_keys "$@" ;;
  prepare|signing|archive|simulator|cleanup) "$phase" "$@" ;;
  *) die "usage: exact/ci/ios.sh <cache-keys [target]|prepare [target]|signing <creds.json>|archive|simulator|cleanup>" ;;
esac
