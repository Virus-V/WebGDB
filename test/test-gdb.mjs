// Offline smoke test: load a riscv64 ELF into the WebAssembly GDB in Node,
// ask it to describe its target, source lines, and disassembly, then exit.
//
// Run: node test/test-gdb.mjs

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { startGdb, hasJspi } from '../web/gdb-client.mjs';

if (!hasJspi()) {
  console.error('This Node.js lacks WebAssembly JSPI. Use Node 24+ (Node 26 works).');
  process.exit(1);
}

const require = createRequire(import.meta.url);
let createGdb = require('../dist/gdb.js');
if (typeof createGdb !== 'function' && typeof createGdb?.default === 'function') {
  createGdb = createGdb.default;
}
const wasm = new Uint8Array(await readFile(new URL('../dist/gdb.wasm', import.meta.url)));
const programPath = '/programs/hello.elf';
const program = new Uint8Array(
  await readFile(new URL('./fixtures/hello.elf', import.meta.url)),
);

let stdout = '';
let stderr = '';
const previousExitCode = process.exitCode;

const gdb = await startGdb({
  createGdb,
  wasm,
  files: { [programPath]: program },
  args: [
    '-nx',
    '-batch',
    programPath,
    '-ex',
    'show version',
    '-ex',
    'show architecture',
    '-ex',
    'info line add_numbers',
    '-ex',
    'info functions add_numbers',
    '-ex',
    'disassemble add_numbers',
    '-ex',
    'ptype add_numbers',
  ],
  onStdout: (text) => {
    stdout += text;
  },
  onStderr: (text) => {
    stderr += text;
  },
});

let timer;
const timeout = new Promise((_, reject) => {
  timer = setTimeout(() => reject(new Error('GDB did not exit within 60 seconds')), 60_000);
});

let status;
try {
  status = await Promise.race([gdb.exited, timeout]);
} catch (error) {
  console.error(stdout);
  console.error(stderr);
  throw error;
} finally {
  clearTimeout(timer);
}
process.exitCode = previousExitCode;

const log = `${stdout}\n${stderr}`;
try {
  assert.match(
    log,
    /This GDB was configured as "--host=wasm32-unknown-emscripten --target=riscv64-unknown-elf"/,
    'GDB was built for the wrong host or target',
  );
  assert.match(
    log,
    /The target architecture is set to "auto" \(currently "riscv:rv64"\)/,
    'GDB did not identify the RISC-V 64 architecture',
  );
  assert.match(
    log,
    /Dump of assembler code for function add_numbers:/,
    'could not disassemble a function from the riscv64 ELF',
  );
  assert.match(log, /hello\.c/, 'DWARF source line information was not loaded');
  assert.match(
    log,
    /static int add_numbers\(int, int\)/,
    'symbol lookup via info functions did not work',
  );
  assert.match(log, /type = int \(int, int\)/, 'type information was not loaded');
} catch (error) {
  console.error('--- GDB stdout ---');
  console.error(stdout);
  console.error('--- GDB stderr ---');
  console.error(stderr);
  throw error;
}

console.log('PASS offline GDB test (riscv64 target, ELF symbols, DWARF, disassembly)');
console.log(`GDB exit status: ${status}`);
