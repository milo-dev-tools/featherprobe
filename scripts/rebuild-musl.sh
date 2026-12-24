#!/usr/bin/env bash
# Run in the source tree root after making Rust 1.100.1, musl targets
# and Zig 0.14.1 available. This builds only, no publishing.
set -euo pipefail
repo=$(pwd -P)
test -f "$repo/agent/Cargo.lock"
test -f "$repo/plugins/backtrace/src/targets.rs"
[[ $(rustc --version) == "rustc 1.100.1 "* ]]
[[ $(zig version) == 0.14.1 ]]
export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$repo/agent/target}"
export RUSTFLAGS="--remap-path-prefix=$CARGO_HOME=/cargo --remap-path-prefix=$CARGO_TARGET_DIR=/target --remap-path-prefix=$repo=/featherprobe"
export CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
tmp=$(mktemp -d)
trap 'rm -f "$tmp/cc-x86_64" "$tmp/cc-aarch64" "$tmp/zig-ar"; rmdir "$tmp"' EXIT
cat > "$tmp/cc-x86_64" <<'CC'
#!/usr/bin/env bash
args=()
for a in "$@"; do case "$a" in --target=*) ;; *) args+=("$a");; esac; done
exec zig cc -target "${0##*/cc-}-linux-musl" "${args[@]}"
CC
cp "$tmp/cc-x86_64" "$tmp/cc-aarch64"
printf '%s\n' '#!/bin/sh' 'exec zig ar "$@"' > "$tmp/zig-ar"
chmod 700 "$tmp"/*
export CC_x86_64_unknown_linux_musl="$tmp/cc-x86_64" CC_aarch64_unknown_linux_musl="$tmp/cc-aarch64"
export AR_x86_64_unknown_linux_musl="$tmp/zig-ar" AR_aarch64_unknown_linux_musl="$tmp/zig-ar"
cargo build --manifest-path agent/Cargo.toml --release --locked --target x86_64-unknown-linux-musl --target aarch64-unknown-linux-musl
cargo build --manifest-path collectors/ssh-summary/Cargo.toml --release --locked --target x86_64-unknown-linux-musl --target aarch64-unknown-linux-musl
for arch in x86_64 aarch64; do
  shasum -a 256 "$CARGO_TARGET_DIR/$arch-unknown-linux-musl/release/featherprobe-agent" "$CARGO_TARGET_DIR/$arch-unknown-linux-musl/release/featherprobe-ssh-summary"
done
