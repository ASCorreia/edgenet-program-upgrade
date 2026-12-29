#!/usr/bin/env bash
# Builds both versions of the program into build/v1.so and build/v2.so.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p build
cargo build-sbf --manifest-path program/Cargo.toml
cp program/target/deploy/versioned.so build/v1.so
cargo build-sbf --manifest-path program/Cargo.toml --features v2
cp program/target/deploy/versioned.so build/v2.so
ls -l build/*.so
