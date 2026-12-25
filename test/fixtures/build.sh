#!/usr/bin/env bash
# Build the tiny test programs.  Uses riscv64-unknown-elf-gcc from PATH, or
# the compiler named by RISCV64_GCC.
set -euo pipefail

cd "$(dirname "$0")"
GCC="${RISCV64_GCC:-riscv64-unknown-elf-gcc}"
command -v "$GCC" >/dev/null 2>&1 || {
  echo "riscv64-unknown-elf-gcc not found; set RISCV64_GCC" >&2
  exit 1
}

"$GCC" -march=rv64gc -mabi=lp64d -nostdlib -static -no-pie -g -O0 \
  -fno-stack-protector -fno-asynchronous-unwind-tables -Wl,--build-id=none \
  -Wl,-e,_start -o hello.elf hello.c

"$GCC" -march=rv32imafc -mabi=ilp32f -mno-relax -nostdlib -nostartfiles \
  -static -g -Wl,-e,_start -o hello-rv32.elf hello.c

"$GCC" -march=rv32imafdc -mabi=ilp32d -mno-relax -nostdlib -nostartfiles \
  -static -g -Wl,-e,_start -o hello-rv32d.elf hello.c

file hello.elf hello-rv32.elf hello-rv32d.elf
