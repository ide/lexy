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
CACHE=${EXACT_CI_CACHE_DIR:-$REPO/exact-cache}
TOOLS_CACHE=$CACHE/tools
ARCHIVE_CACHE=$CACHE/archives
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
rust_channel() { sed -n 's/^channel = "\(.*\)"$/\1/p' "$APP/rust-toolchain.toml"; }

cache_keys() {
  local rust tools_sig contracts_sig archive_prefix
  rust=$(rust_channel)
  tools_sig=$(printf '%s\n%s\n' "$EXACT_COMMIT" "$TS_TOOLS_PACKAGES" | shasum -a 256 | cut -c1-16)
  contracts_sig=$(
    cd "$APP"
    {
      printf 'app.json\0'
      cat app.json
      for f in $(LC_ALL=C ls -- *.contract | grep -v '^exact-version\.contract$'); do
        printf '\0%s\0' "$f"
        cat "$f"
      done
    } | shasum -a 256 | cut -c1-16
  )
  archive_prefix="exact-archive-v1-${EXACT_COMMIT:0:12}-${rust}-"
  output tools_key "exact-tools-v2-${rust}-${tools_sig}"
  output archive_key "${archive_prefix}${contracts_sig}"
  output archive_restore_prefix "$archive_prefix"
}

ensure_bun_and_rustup() {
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

install_rust_toolchain() {
  local rust=$1 installed
  log "Rust $rust"
  # Install rustc/cargo with both aarch64-apple-ios and wasm32-unknown-unknown (required by
  # exact-static-web's build script when building exact-apple-tool). RUSTUP_TOOLCHAIN bypasses
  # rust-toolchain.toml so rustup skips unused components (rustfmt, clippy, llvm-tools).
  installed=$(rustup target list --installed --toolchain "$rust" 2>/dev/null || true)
  if ! printf '%s\n' "$installed" | grep -qx 'aarch64-apple-ios' ||
     ! printf '%s\n' "$installed" | grep -qx 'wasm32-unknown-unknown'; then
    rustup toolchain install "$rust" --profile minimal --target aarch64-apple-ios,wasm32-unknown-unknown >&2
  fi
}

fetch_exact3() {
  log "Exact3 $EXACT_COMMIT"
  if [ ! -d "$EXACT/.git" ]; then
    git init -q "$EXACT"
  fi
  if [ "$(git -C "$EXACT" rev-parse HEAD 2>/dev/null || true)" != "$EXACT_COMMIT" ]; then
    git -C "$EXACT" fetch -q --depth 1 "$EXACT_REPO" "$EXACT_COMMIT"
    git -C "$EXACT" checkout -q --detach FETCH_HEAD
  fi
}

setup_ts_tools() {
  local tools=$STATE/ts-tools
  if [ -f "$TOOLS_CACHE/ts-tools.tar" ]; then
    rm -rf "$tools"
    mkdir -p "$tools"
    tar -xf "$TOOLS_CACHE/ts-tools.tar" -C "$tools"
  else
    mkdir -p "$tools/bin"
    # shellcheck disable=SC2086
    npm install --prefix "$tools" --ignore-scripts --no-audit --no-fund --no-save \
      $TS_TOOLS_PACKAGES >&2
    ln -sfn ../node_modules/@esbuild/darwin-arm64/bin/esbuild "$tools/bin/esbuild"
    ln -sfn node_modules/@typescript/typescript-darwin-arm64/lib "$tools/lib"
  fi
}

has_cached_tools() {
  [ -f "$TOOLS_CACHE/exact-ts-build" ] &&
    [ -f "$TOOLS_CACHE/contract" ] &&
    [ -f "$TOOLS_CACHE/exact-apple-tool" ] &&
    [ -f "$TOOLS_CACHE/ts-tools.tar" ]
}

install_exact_tools() {
  local tools=$STATE/ts-tools
  SAVE_TOOLS=false
  mkdir -p "$EXACT/target/debug"
  if has_cached_tools; then
    log "Restoring Exact3 host tools from cache"
    cp "$TOOLS_CACHE/exact-ts-build" "$TOOLS_CACHE/contract" "$TOOLS_CACHE/exact-apple-tool" \
      "$EXACT/target/debug/"
    chmod +x "$EXACT/target/debug/exact-ts-build" \
      "$EXACT/target/debug/contract" \
      "$EXACT/target/debug/exact-apple-tool"
  else
    log "Building Exact3 host tools"
    (
      cd "$EXACT" &&
        CARGO_PROFILE_DEV_DEBUG=0 \
        CARGO_PROFILE_DEV_STRIP=symbols \
        CARGO_INCREMENTAL=0 \
        cargo build --locked --bin exact-ts-build --bin contract --bin exact-apple-tool >&2
    )
    mkdir -p "$TOOLS_CACHE"
    cp "$EXACT/target/debug/exact-ts-build" \
      "$EXACT/target/debug/contract" \
      "$EXACT/target/debug/exact-apple-tool" \
      "$TOOLS_CACHE/"
    rm -f "$tools/bin/exact-ts-build"
    tar -cf "$TOOLS_CACHE/ts-tools.tar" -C "$tools" .
    SAVE_TOOLS=true
  fi
  ln -sfn "$EXACT/target/debug/exact-ts-build" "$tools/bin/exact-ts-build"
}

write_deps_env() {
  local rust=$1
  local tools=$STATE/ts-tools
  mkdir -p "$ARCHIVE_CACHE"
  printf 'export RUSTUP_TOOLCHAIN=%q\nexport EXACT3=%q\nexport EXACT_TS_TOOLS_DIR=%q\nexport EXACT_ARCHIVE_CACHE_DIR=%q\nexport EXACT_ARCHIVE_CACHE_SALT=%q\n' \
    "$rust" "$EXACT" "$tools" "$ARCHIVE_CACHE" "$EXACT_COMMIT" >> "$STATE/env.sh"
  remember 'export CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_DEV_STRIP=symbols CARGO_INCREMENTAL=0'
}

toolchain() {
  ensure_bun_and_rustup
  local rust
  rust=$(rust_channel)
  install_rust_toolchain "$rust"
  export RUSTUP_TOOLCHAIN="$rust"
  printf 'export RUSTUP_TOOLCHAIN=%q\n' "$rust" >> "$STATE/env.sh"
  log "Xcode"
  xcodebuild -version >&2
  # The SVG filter kernels need the Metal toolchain, a separate download since Xcode 26.
}

deps() {
  local rust
  rust=$(rust_channel)
  export RUSTUP_TOOLCHAIN="$rust"
  local pnpm_pid ts_pid status=0
  (cd "$REPO" && pnpm install --frozen-lockfile --prefer-offline >&2) &
  pnpm_pid=$!
  setup_ts_tools &
  ts_pid=$!

  fetch_exact3
  wait "$ts_pid" || status=$?
  [ "$status" -eq 0 ] || { wait "$pnpm_pid" || true; exit "$status"; }

  # Call install_exact_tools directly so set -e stays active under macOS Bash 3.2
  install_exact_tools
  wait "$pnpm_pid" || status=$?
  [ "$status" -eq 0 ] || exit "$status"

  write_deps_env "$rust"
  output save_tools "$SAVE_TOOLS"
}

prepare() {
  ensure_bun_and_rustup
  local rust
  rust=$(rust_channel)
  export RUSTUP_TOOLCHAIN="$rust"

  local rust_pid git_pid pnpm_pid ts_pid
  install_rust_toolchain "$rust" &
  rust_pid=$!
  fetch_exact3 &
  git_pid=$!
  (cd "$REPO" && pnpm install --frozen-lockfile --prefer-offline >&2) &
  pnpm_pid=$!
  setup_ts_tools &
  ts_pid=$!

  local git_status=0 ts_status=0 rust_status=0 pnpm_status=0
  wait "$git_pid" || git_status=$?
  wait "$ts_pid" || ts_status=$?
  if [ "$git_status" -ne 0 ] || [ "$ts_status" -ne 0 ]; then
    wait "$rust_pid" || true
    wait "$pnpm_pid" || true
    exit 1
  fi

  # Call install_exact_tools directly so set -e stays active under macOS Bash 3.2
  if has_cached_tools; then
    install_exact_tools
    wait "$rust_pid" || rust_status=$?
    if [ "$rust_status" -eq 0 ] && [ ! -d "${CARGO_HOME:-$HOME/.cargo}/git/checkouts" ]; then
      log "Fetching Cargo dependencies for iOS core"
      (cd "$EXACT" && cargo fetch --locked --target aarch64-apple-ios >&2) || rust_status=$?
    fi
    wait "$pnpm_pid" || pnpm_status=$?
  else
    wait "$rust_pid" || rust_status=$?
    if [ "$rust_status" -ne 0 ]; then
      wait "$pnpm_pid" || true
      exit "$rust_status"
    fi
    install_exact_tools
    wait "$pnpm_pid" || pnpm_status=$?
  fi

  if [ "$rust_status" -ne 0 ] || [ "$pnpm_status" -ne 0 ]; then
    exit 1
  fi

  write_deps_env "$rust"
  log "Xcode"
  xcodebuild -version >&2
  output save_tools "$SAVE_TOOLS"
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

  mkdir -p "$ARCHIVE_CACHE"
  local before_archives after_archives save_archive=false
  before_archives=$(find "$ARCHIVE_CACHE" -maxdepth 1 -name '*-libexact_apple_inputs.a' -exec basename {} \; 2>/dev/null | LC_ALL=C sort)

  local ipa=$APP/dist/Lexy.ipa
  mkdir -p "$APP/dist"
  local bundle stage
  bundle=$(exact_bun "$APP/exact.mjs" device)
  [ -f "$bundle/Info.plist" ] || die "Device build did not produce an app. Check the Exact3 build log."

  after_archives=$(find "$ARCHIVE_CACHE" -maxdepth 1 -name '*-libexact_apple_inputs.a' -exec basename {} \; 2>/dev/null | LC_ALL=C sort)
  if [ -n "$after_archives" ] && [ "$after_archives" != "$before_archives" ]; then
    local newest
    newest=$(ls -t "$ARCHIVE_CACHE"/*-libexact_apple_inputs.a | head -1)
    for f in "$ARCHIVE_CACHE"/*-libexact_apple_inputs.a; do
      [ "$f" = "$newest" ] || rm -f "$f"
    done
    save_archive=true
    log "Exact3 iOS archive cached ($(du -h "$newest" | cut -f1))"
  elif [ -n "$after_archives" ]; then
    log "Exact3 iOS archive restored from cache"
  fi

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
  output save_archive "$save_archive"
}

cleanup() {
  [ -n "${EXACT_CI_KEYCHAIN:-}" ] || return 0
  security delete-keychain "$EXACT_CI_KEYCHAIN" 2>/dev/null || true
}

phase=${1:-}
shift || true
case "$phase" in
  cache-keys) cache_keys "$@" ;;
  toolchain|deps|prepare|signing|archive|cleanup) "$phase" "$@" ;;
  *) die "usage: exact/ci/ios.sh <cache-keys|toolchain|deps|prepare|signing <creds.json>|archive|cleanup>" ;;
esac
