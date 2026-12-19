#!/bin/zsh
set -eu
here=${0:A:h}
exact=${EXACT3:-$here/../../../exact}
cd "$exact"
cargo build --locked -p contract -p exact-plan -p exact-core-engine -p exact-engine-api -p exact-kernel-style -p exact-scene
directory=$(mktemp -d)
trap 'rm -rf "$directory"' EXIT
cp "$here"/../lexy/*.contract "$here"/../lexy/app.json "$here"/../lexy/app.forma "$directory/"
cp -R "$here/../lexy/assets" "$directory/"
cp "$here/duo-layout.contract" "$directory/app.contract"
"$exact/target/debug/contract" build "$directory/app.contract" --target ios --errors-only -o "$directory/duo-layout.plan"
dependencies=()
for directoryPath in target/debug/deps(N/) target/debug/build/*/*/out(N/); do
  dependencies+=("-Ldependency=$directoryPath")
done
rustc --edition=2021 --test "$here/duo-layout.rs" "${dependencies[@]}" \
  --extern exact_core_engine=target/debug/libexact_core_engine.rlib \
  --extern exact_engine_api=target/debug/libexact_engine_api.rlib \
  --extern exact_kernel_style=target/debug/libexact_kernel_style.rlib \
  --extern exact_plan=target/debug/libexact_plan.rlib \
  --extern exact_scene=target/debug/libexact_scene.rlib \
  -o "$directory/duo-layout"
LEXY_DUO_LAYOUT_PLAN="$directory/duo-layout.plan" "$directory/duo-layout"
