#!/usr/bin/env bash
# SPDX-License-Identifier: BSD-3-Clause
# Build wasm GMP/MPFR/Expat, then GDB for riscv64-unknown-elf.
set -euo pipefail
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
bash "$ROOT/scripts/build-deps.sh"
bash "$ROOT/scripts/build-gdb.sh"
