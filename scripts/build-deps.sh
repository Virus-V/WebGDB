#!/usr/bin/env bash
# SPDX-License-Identifier: BSD-3-Clause
#
# Cross-build GMP, MPFR and Expat for wasm32 with Emscripten.  The resulting
# static archives are needed by scripts/build-gdb.sh.  Source trees are copied
# into build/src/ because autotools writes into the tree it configures.
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
BUILD_DIR="$ROOT/build"
SOURCE_DIR="$BUILD_DIR/src"
PREFIX="$BUILD_DIR/prefix"
DEPS="$ROOT/deps"

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

find_emcc() {
  if command -v emcc >/dev/null 2>&1; then
    return
  fi
  local env_script="${EMSDK:-$HOME/emsdk}/emsdk_env.sh"
  # shellcheck disable=SC1090
  [ -f "$env_script" ] && source "$env_script"
  command -v emcc >/dev/null 2>&1 ||
    fail "emcc not found. Install emsdk 6.0.13 and source emsdk_env.sh, or set EMSDK=."
}

find_emcc
emcc --version | head -1

WASM_FLAGS=(-fwasm-exceptions -sWASM_LEGACY_EXCEPTIONS=0 -sSUPPORT_LONGJMP=wasm)
DEFAULT_CFLAGS="-O2 ${WASM_FLAGS[*]}"
DEFAULT_LDFLAGS="${WASM_FLAGS[*]}"
export CFLAGS="${CFLAGS:-$DEFAULT_CFLAGS}"
export CXXFLAGS="${CXXFLAGS:-$CFLAGS}"
export LDFLAGS="${LDFLAGS:-$DEFAULT_LDFLAGS}"
export MAKEFLAGS="${MAKEFLAGS:--j$(nproc)}"

mkdir -p "$SOURCE_DIR" "$PREFIX"

prepare_sources() {
  if [ ! -d "$SOURCE_DIR/gmp" ]; then
    if [ -d "$DEPS/gmp-6.3.0" ]; then
      cp -a "$DEPS/gmp-6.3.0" "$SOURCE_DIR/gmp"
    else
      tar -xf "$DEPS/gmp-6.3.0.tar.xz" -C "$SOURCE_DIR" \
        --strip-components=1 --one-top-level="$SOURCE_DIR/gmp"
    fi
  fi

  if [ ! -d "$SOURCE_DIR/mpfr" ]; then
    if [ -d "$DEPS/mpfr-4.2.2" ]; then
      cp -a "$DEPS/mpfr-4.2.2" "$SOURCE_DIR/mpfr"
    else
      tar -xf "$DEPS/mpfr-4.2.2.tar.xz" -C "$SOURCE_DIR" \
        --strip-components=1 --one-top-level="$SOURCE_DIR/mpfr"
    fi
  fi

  if [ ! -d "$SOURCE_DIR/expat" ]; then
    local expat_tree=""
    if [ -d "$DEPS/libexpat-R_2_9_0/expat" ]; then
      expat_tree="$DEPS/libexpat-R_2_9_0/expat"
    elif [ -d "$DEPS/expat" ]; then
      expat_tree="$DEPS/expat"
    else
      tar -xf "$DEPS/expat-2.9.0.tar.gz" -C "$SOURCE_DIR"
      expat_tree="$SOURCE_DIR/libexpat-R_2_9_0/expat"
    fi
    cp -a "$expat_tree" "$SOURCE_DIR/expat"
  fi
}

build_gmp() {
  if [ -f "$PREFIX/lib/libgmp.a" ]; then
    echo "GMP already built"
    return
  fi
  (
    cd "$SOURCE_DIR/gmp"
    if [ ! -f Makefile ]; then
      emconfigure ./configure --prefix="$PREFIX" --disable-shared --enable-static \
        --host none --disable-assembly CC_FOR_BUILD=gcc
    fi
    emmake make install MAKEINFO=true
  )
}

build_mpfr() {
  if [ -f "$PREFIX/lib/libmpfr.a" ]; then
    echo "MPFR already built"
    return
  fi
  (
    cd "$SOURCE_DIR/mpfr"
    if [ ! -f Makefile ]; then
      emconfigure ./configure --prefix="$PREFIX" --disable-shared --enable-static \
        --with-gmp="$PREFIX"
    fi
    emmake make install MAKEINFO=true
  )
}

build_expat() {
  if [ -f "$PREFIX/lib/libexpat.a" ]; then
    echo "Expat already built"
    return
  fi
  (
    cd "$SOURCE_DIR/expat"
    [ -f configure ] || ./buildconf.sh
    if [ ! -f Makefile ]; then
      emconfigure ./configure --prefix="$PREFIX" --disable-shared --enable-static \
        --without-docbook --without-examples --without-tests --without-xmlwf \
        --host=wasm32-unknown-emscripten
    fi
    emmake make install MAKEINFO=true
  )
}

prepare_sources
echo "== GMP"
build_gmp
echo "== MPFR"
build_mpfr
echo "== Expat"
build_expat

echo
echo "Built wasm libraries in $PREFIX/lib:"
ls -lh "$PREFIX/lib"/lib{gmp,mpfr,expat}.a
