#!/usr/bin/env bash
set -euo pipefail

# Read exact wasm-bindgen version pinned in Cargo.lock
REQUIRED=$(awk '/^name = "wasm-bindgen"$/{found=1} found && /^version/{gsub(/"/, "", $3); print $3; exit}' Cargo.lock)
INSTALLED=$(wasm-bindgen --version 2>/dev/null | awk '{print $2}' || true)

if [ "$INSTALLED" != "$REQUIRED" ]; then
  echo "wasm-bindgen-cli $INSTALLED != $REQUIRED — installing $REQUIRED"
  if command -v cargo-binstall &>/dev/null; then
    cargo binstall "wasm-bindgen-cli@$REQUIRED" --no-confirm
  else
    cargo install wasm-bindgen-cli --version "$REQUIRED" --locked
  fi
fi

# keeps this machine's ~/.cargo path out of the panic locations the wasm embeds
RUSTFLAGS="--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo" \
  cargo build --release --target wasm32-unknown-unknown
wasm-bindgen --target bundler --out-dir pkg target/wasm32-unknown-unknown/release/inflate_wasm.wasm
rm -f pkg/inflate_wasm_bg.wasm.d.ts

# src/wrapper.ts instantiates the wasm itself, so it imports the glue in
# inflate_wasm_bg.js, which ships untyped, rather than the inflate_wasm.js entry.
{
  cat pkg/inflate_wasm.d.ts
  echo 'export function __wbg_set_wasm(exports: WebAssembly.Exports): void;'
} >pkg/inflate_wasm_bg.d.ts

# wasm-bindgen emits `getStringFromWasm0` as a TextDecoder.decode over a
# subarray of WebAssembly.Memory. That buffer is a RESIZABLE ArrayBuffer, and
# TextDecoder.decode rejects views over resizable buffers in browsers, so every
# string leaving Rust throws — and since the only strings this crate returns are
# error messages, the module cannot report its own errors: consumers see
# "TypeError: ... must not be resizable" in place of the real cause. The Vec<u8>
# path is unaffected because wasm-bindgen already emits `.slice()` there.
#
# Copy before decoding. Patched here rather than by hand, because the command
# above regenerates pkg/ and an edit there is lost on the next build.
# Idempotent, and fails loudly if the upstream shape changes.
# Rationale in full: bgzf-filehandle agent-docs/adr/0002.
glue=pkg/inflate_wasm_bg.js
decode='return decodeText(getUint8ArrayMemory0().subarray(ptr, ptr + len));'
if grep -qF "$decode" "$glue"; then
  perl -pi -e 's/\Qsubarray(ptr, ptr + len)\E\);$/subarray(ptr, ptr + len).slice());/' "$glue"
  grep -qF '.slice());' "$glue" || { echo "string-decode patch did not apply to $glue" >&2; exit 1; }
  echo "patched getStringFromWasm0 to copy out of wasm memory"
elif grep -qF '.slice());' "$glue"; then
  echo "getStringFromWasm0 already copies"
else
  echo "wasm-bindgen changed getStringFromWasm0; re-check the resizable-buffer patch" >&2
  exit 1
fi

# Leave the reason beside the stray .slice(), for whoever opens the generated
# file and wonders why it is there. Emitted here for the same reason the patch
# itself is: wasm-bindgen rewrites this file above, so a comment added to it by
# hand is gone on the next build -- which is exactly what happened
# to the one b9d1007 wrote, leaving a phantom 14-line deletion in every rebuild
# since. webpack carries it into the inlined bundle (production mode, but
# `optimization.minimize` is off, so comments survive).
if ! grep -qF '// .slice() is load-bearing' "$glue"; then
  perl -pi -e 'print "    // .slice() is load-bearing: getUint8ArrayMemory0() is a view over\n    // WebAssembly.Memory, whose buffer is a RESIZABLE ArrayBuffer, and\n    // TextDecoder.decode rejects those in browsers. Without the copy every\n    // string leaving Rust throws -- and the only strings this crate returns\n    // are error messages, so the module could not report its own errors.\n    // Emitted by crate/build-wasm.sh; an edit here is lost on the next build.\n" if /\Qsubarray(ptr, ptr + len).slice()\E/;' "$glue"
  grep -qF '// .slice() is load-bearing' "$glue" || { echo "annotation did not apply to $glue" >&2; exit 1; }
  echo "annotated the string-decode copy"
fi
