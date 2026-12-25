#!/usr/bin/env bash
# SPDX-License-Identifier: BSD-3-Clause
# Copyright (c) 2026 Virus.V
#
# Create the GPL corresponding-source archive for a webgdb release.
#
# The archive contains the exact GDB source tree used by scripts/build-gdb.sh,
# the local GDB patches, the build scripts, and the GMP/MPFR/Expat source
# tarballs.  The source trees keep their own license files.  Upload it as a
# release asset next to dist/gdb.*.
#
# Usage: scripts/make-source-bundle.sh [output.tar.xz]
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
GDB_SRC="${GDB_SRC:-$ROOT/binutils}"
OUT="${1:-$ROOT/build/webgdb-$(node -p "require('$ROOT/package.json').version")-sources.tar.xz}"

[ -d "$GDB_SRC" ] || {
  echo "GDB source tree not found: $GDB_SRC" >&2
  echo "Put binutils-gdb in $GDB_SRC (see docs/BUILDING.md) or set GDB_SRC." >&2
  exit 1
}
[ -d "$ROOT/patches" ] && [ -d "$ROOT/scripts" ] || {
  echo "missing patches/ or scripts/ under $ROOT" >&2
  exit 1
}
for f in "$ROOT/deps"/*.tar.*; do
  [ -f "$f" ] || {
    echo "missing dependency source tarball: $f" >&2
    exit 1
  }
done

GDB_COMMIT=unknown
if [ -d "$GDB_SRC/.git" ]; then
  GDB_COMMIT=$(git -C "$GDB_SRC" rev-parse HEAD)
  if [ -n "$(git -C "$GDB_SRC" status --porcelain)" ]; then
    echo "warning: $GDB_SRC has uncommitted changes; they are not included." >&2
  fi
fi

OUT_DIR=$(mkdir -p "$(dirname "$OUT")" && cd "$(dirname "$OUT")" && pwd)
OUT="$OUT_DIR/$(basename "$OUT")"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
NAME="webgdb-$(node -p "require('$ROOT/package.json').version")-sources"
DEST="$WORK/$NAME"
mkdir -p "$DEST/binutils" "$DEST/deps"

if [ -d "$GDB_SRC/.git" ]; then
  git -C "$GDB_SRC" archive --format=tar HEAD | tar -xf - -C "$DEST/binutils"
else
  (cd "$GDB_SRC" && tar --exclude=.git -cf - .) | tar -xf - -C "$DEST/binutils"
fi

cp -a "$ROOT/patches" "$DEST/patches"
cp -a "$ROOT/scripts" "$DEST/scripts"
cp -a "$ROOT/deps"/*.tar.* "$DEST/deps/"
cp -a "$ROOT/LICENSE" "$ROOT/README.md" "$ROOT/docs" "$DEST/"
printf '%s\n' "$GDB_COMMIT" > "$DEST/GDB-COMMIT"

tar -C "$WORK" -cJf "$OUT" "$NAME"
(
  cd "$OUT_DIR"
  sha256sum "$(basename "$OUT")" > "$(basename "$OUT").sha256"
)
ls -lh "$OUT" "$OUT.sha256"
echo "wrote $OUT"
