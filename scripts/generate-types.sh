#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
output=$(mktemp -d)
cargo run --quiet --release --manifest-path types/Cargo.toml -- "$output"
rm -rf src/generated
mkdir -p src/generated
cp -R "$output"/. src/generated/
rm -rf "$output"
npx --no-install vp fmt src/generated
