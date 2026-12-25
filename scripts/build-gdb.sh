#!/usr/bin/env bash
# SPDX-License-Identifier: BSD-3-Clause
#
# Build GDB for riscv64-unknown-elf as a wasm32 Emscripten module and install
# the runtime files in dist/.  Run scripts/build-deps.sh first so that GMP,
# MPFR and Expat are available in build/prefix/.
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
BUILD_DIR="$ROOT/build"
SOURCE_DIR="$BUILD_DIR/src"
PREFIX="$BUILD_DIR/prefix"
GDB_BUILD="$BUILD_DIR/build-gdb"
PATCHES="$ROOT/patches"

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

find_emcc() {
  local saved_cache=""
  if [ -n "${EM_CACHE:-}" ]; then
    saved_cache="$EM_CACHE"
  fi

  if ! command -v emcc >/dev/null 2>&1; then
    local env_script="${EMSDK:-$HOME/emsdk}/emsdk_env.sh"
    # shellcheck disable=SC1090
    [ -f "$env_script" ] && source "$env_script"
  fi

  # emsdk_env.sh may reset EM_CACHE; restore a caller-supplied value.
  if [ -n "$saved_cache" ]; then
    export EM_CACHE="$saved_cache"
  fi

  command -v emcc >/dev/null 2>&1 ||
    fail "emcc not found. Install emsdk 6.0.13 and source emsdk_env.sh, or set EMSDK=."
}

find_emcc
emcc --version | head -1

for lib in gmp mpfr expat; do
  [ -f "$PREFIX/lib/lib$lib.a" ] ||
    fail "Missing wasm library $PREFIX/lib/lib$lib.a; run scripts/build-deps.sh first."
done

WASM_FLAGS=(-fwasm-exceptions -sWASM_LEGACY_EXCEPTIONS=0 -sSUPPORT_LONGJMP=wasm)
export CFLAGS="${CFLAGS:--Oz -flto ${WASM_FLAGS[*]}}"
export CXXFLAGS="${CXXFLAGS:-$CFLAGS}"
export LDFLAGS="${LDFLAGS:--flto ${WASM_FLAGS[*]}}"
export MAKEFLAGS="${MAKEFLAGS:--j$(nproc)}"
export CPPFLAGS="-D__STDC_ISO_10646__=201706L -Dposix_spawnp=posix_spawn ${CPPFLAGS:-}"

# Answers for configure probes that Emscripten's libc cannot run correctly.
export bash_cv_signal_vintage=posix
export ac_cv_func_psignal=yes
export ac_cv_func_posix_spawn=yes
export ac_cv_func_posix_spawnp=yes
export ax_cv_PTHREAD_CLANG=no
export PTHREAD_LIBS=-lpthread

# JSPI is required for GDB's synchronous poll() implementation.  Exporting
# main() as a JSPI function lets Emscripten suspend it on a JavaScript promise.
LINK_FLAGS=(
  -sJSPI
  -sJSPI_EXPORTS=main
  -sMODULARIZE=1
  -sEXPORT_NAME=createGdb
  -sINVOKE_RUN=0
  -sEXIT_RUNTIME=1
  -sENVIRONMENT=web,worker,node
  -sFORCE_FILESYSTEM=1
  -sEXPORTED_RUNTIME_METHODS=callMain,FS
  -sALLOW_MEMORY_GROWTH=1
  -sINITIAL_MEMORY=64MB
  -sSTACK_SIZE=8MB
)
export LOADLIBES="${LINK_FLAGS[*]}"

CONFIGURE_OPTIONS=(
  --prefix="$BUILD_DIR/gdb-install"
  --target=riscv64-unknown-elf
  --build="$(gcc -dumpmachine)"
  --host=wasm32-unknown-emscripten
  --disable-nls
  --disable-werror
  --disable-threading
  --disable-source-highlight
  --disable-tui
  --disable-sim
  --disable-libctf
  --disable-libbacktrace
  --disable-plugins
  --without-python
  --without-guile
  --without-debuginfod
  --without-xxhash
  --without-lzma
  --without-zstd
  --without-babeltrace
  --without-intel-pt
  --with-gmp="$PREFIX"
  --with-mpfr="$PREFIX"
  --with-expat
  --with-libexpat-prefix="$PREFIX"
)

mkdir -p "$SOURCE_DIR" "$GDB_BUILD"

if [ ! -d "$SOURCE_DIR/binutils-gdb" ]; then
  echo "== Copying binutils-gdb source to $SOURCE_DIR/binutils-gdb"
  cp -a "$ROOT/binutils" "$SOURCE_DIR/binutils-gdb"
fi

# GDB's enum-flags.h uses an out-of-range enum cast that recent Clang rejects.
if ! grep -q 'EnumHasFixedUnderlyingType' \
  "$SOURCE_DIR/binutils-gdb/gdbsupport/enum-flags.h"; then
  echo "== Applying enum-flags patch"
  patch -d "$SOURCE_DIR/binutils-gdb" -p1 < "$PATCHES/0001-enum-flags-wasm-clang.patch"
fi

# Drop unused language frontends and subsystems to keep the wasm small.
if [ ! -f "$SOURCE_DIR/binutils-gdb/gdb/wasm-trim-stubs.c" ]; then
  echo "== Applying wasm trim patch"
  patch -d "$SOURCE_DIR/binutils-gdb" -p1 < "$PATCHES/0002-trim-wasm-gdb.patch"
fi

(
  cd "$GDB_BUILD"
  if [ ! -f Makefile ]; then
    echo "== Configuring GDB"
    emconfigure "$SOURCE_DIR/binutils-gdb/configure" "${CONFIGURE_OPTIONS[@]}"
  fi
  echo "== Building all-gdb"
  emmake make all-gdb MAKEINFO=true
)

echo "== Installing artifacts into dist/"
mkdir -p "$ROOT/dist"
install -m 644 "$GDB_BUILD/gdb/gdb" "$ROOT/dist/gdb.js"
install -m 644 "$GDB_BUILD/gdb/gdb.wasm" "$ROOT/dist/gdb.wasm"
gzip -9 -n -c "$ROOT/dist/gdb.wasm" > "$ROOT/dist/gdb.wasm.gz"
chmod 644 "$ROOT/dist/gdb.js" "$ROOT/dist/gdb.wasm" "$ROOT/dist/gdb.wasm.gz"
ls -lh "$ROOT/dist/gdb.js" "$ROOT/dist/gdb.wasm" "$ROOT/dist/gdb.wasm.gz"
printf 'gdb.wasm.gz: %s bytes\n' "$(wc -c < "$ROOT/dist/gdb.wasm.gz" | tr -d ' ')"
