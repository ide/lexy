#!/bin/zsh
set -eu
here=${0:A:h}
cd "${EXACT3:-$here/../../../exact3}"
cargo build --locked -p exact-plan -p exact-js-ibex
directory=$(mktemp -d)
trap 'if test -f "$directory/demo"; then unlink "$directory/demo"; fi; rmdir "$directory"' EXIT
dependencies=()
for directoryPath in target/debug/deps(N/) target/debug/build/*/*/out(N/); do
  dependencies+=("-Ldependency=$directoryPath")
done
rustc --edition=2021 --test "$here/demo.rs" "${dependencies[@]}" \
  --extern exact_js_ibex=target/debug/libexact_js_ibex.rlib \
  --extern exact_plan=target/debug/libexact_plan.rlib -o "$directory/demo"
cd "$here/../lexy"
"$directory/demo"
