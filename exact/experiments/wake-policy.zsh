#!/bin/zsh
set -eu
here=${0:A:h}
exact=${EXACT3:-$here/../../../exact}
native_target="$exact/target/native-test"
cd "$exact"
if [[ ! -x "$exact/target/debug/contract" ]]; then
  cargo build --locked -p contract
fi
RUSTFLAGS="--cfg exact_native --cfg exact_hatches" CARGO_TARGET_DIR="$native_target" \
  cargo build --locked -p exact-plan -p exact-core-engine -p exact-engine-api -p exact-kernel-style -p exact-scene
directory=$(mktemp -d)
trap 'rm -rf "$directory"' EXIT
"$exact/target/debug/contract" build "$here/../lexy/app.contract" --target ios --errors-only -o "$directory/app.plan"
dependencies=()
for directoryPath in "$native_target"/debug/deps(N/) "$native_target"/debug/build/*/*/out(N/); do
  dependencies+=("-Ldependency=$directoryPath")
done
rustc --edition=2021 --cfg exact_native --cfg exact_hatches --test "$here/wake-policy.rs" "${dependencies[@]}" \
  --extern exact_core_engine="$native_target/debug/libexact_core_engine.rlib" \
  --extern exact_engine_api="$native_target/debug/libexact_engine_api.rlib" \
  --extern exact_kernel_style="$native_target/debug/libexact_kernel_style.rlib" \
  --extern exact_plan="$native_target/debug/libexact_plan.rlib" \
  --extern exact_scene="$native_target/debug/libexact_scene.rlib" \
  -o "$directory/wake-policy"
LEXY_APP_PLAN="$directory/app.plan" "$directory/wake-policy"
