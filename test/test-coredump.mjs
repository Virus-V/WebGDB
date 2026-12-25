// Offline coredump tests:
//   * parse the BFLB serial log format (segments/base64/CRC, no metadata)
//   * serve a coredump through the in-browser RSP target
//   * connect the wasm GDB to it using /dev/coredump
//
// Run: node test/test-coredump.mjs

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { startGdb } from '../web/gdb-client.mjs';
import {
  parseBflbCoredumpLog,
  selectBflbCoredumpBlock,
  buildRegisterState,
  crc32,
} from '../web/coredump.mjs';
import { CoredumpRspServer } from '../web/coredump-target.mjs';

const require = createRequire(import.meta.url);
let createGdb = require('../dist/gdb.js');
if (typeof createGdb !== 'function' && typeof createGdb?.default === 'function') {
  createGdb = createGdb.default;
}
const wasm = new Uint8Array(await readFile(new URL('../dist/gdb.wasm', import.meta.url)));

async function runGdbWithCoredump({ elfFile, logFile, programName, commands }) {
  const elf = new Uint8Array(await readFile(new URL(elfFile, import.meta.url)));
  const text = await readFile(new URL(logFile, import.meta.url), 'utf8');
  const parsed = parseBflbCoredumpLog(text);
  const server = new CoredumpRspServer({
    parsed,
    elfBytes: elf,
  });

  let stdout = '';
  let stderr = '';
  let gdb;
  const queued = [];
  server.setSender((bytes) => {
    if (gdb) {
      gdb.coredumpRemote(bytes);
    } else {
      queued.push(bytes);
    }
  });

  const programPath = `/programs/${programName}`;
  gdb = await startGdb({
    createGdb,
    wasm,
    files: { [programPath]: elf },
    args: [
      '-nx',
      '-batch',
      programPath,
      '-ex',
      'set pagination off',
      '-ex',
      'target remote /dev/coredump',
      ...commands.flatMap((command) => ['-ex', command]),
    ],
    onCoredump: (bytes) => server.receive(bytes),
    onStdout: (textChunk) => {
      stdout += textChunk;
    },
    onStderr: (textChunk) => {
      stderr += textChunk;
    },
  });

  for (const bytes of queued.splice(0)) {
    gdb.coredumpRemote(bytes);
  }

  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('coredump GDB test timed out')),
      60_000,
    );
  });
  try {
    await Promise.race([gdb.exited, timeout]);
  } catch (error) {
    console.error('--- GDB stdout ---');
    console.error(stdout);
    console.error('--- GDB stderr ---');
    console.error(stderr);
    throw error;
  } finally {
    clearTimeout(timer);
  }
  return { server, parsed, log: `${stdout}\n${stderr}` };
}

// ---------------------------------------------------------------------------
// 1. Parser: real BFLB serial coredump log (three coredump blocks, some
// sections intentionally corrupt in the serial capture).

const realLog = await readFile(
  new URL('./fixtures/bflb-coredump.log', import.meta.url),
  'utf8',
);
const real = parseBflbCoredumpLog(realLog);
assert.equal(real.count, 3, 'expected three coredump blocks');
assert.equal(real.selectedIndex, 0, 'should select the most complete block');
assert.equal(real.selected.sectionCount, 11, 'expected 11 valid sections');
assert.ok(real.warnings.length >= 1, 'expected CRC/length warnings');
assert.equal(real.crash, undefined, 'parser must not invent crash metadata');
assert.equal(real.metadata, undefined, 'parser must not parse text metadata');
assert.equal(real.registers, undefined, 'parser must not parse registers');
const crashSection = real.selected.sections.find(
  (section) => section.name === 'crash1',
);
assert.ok(crashSection, 'crash1 section missing');
assert.equal(crashSection.addr, 0xf0004000n);
assert.equal(crashSection.length, 12);
assert.deepEqual(
  [...crashSection.data],
  [0x03, 0x00, 0x00, 0x30, 0x00, 0x00, 0x00, 0x00, 0xec, 0x9e, 0x02, 0xa0],
  'crash1 must be exposed as raw memory without interpretation',
);
const ram = real.selected.sections.find((section) => section.addr === 0x62fc1400n);
assert.ok(ram, 'expected RAM section at 0x62fc1400');
assert.deepEqual(
  [...ram.data.slice(0, 4)],
  [0x9c, 0x64, 0xfc, 0x62],
  'decoded memory bytes do not match the sample',
);
assert.equal(real.blocks.length, 3, 'all coredump blocks should be retained');
assert.equal(
  real.blocks[1].sectionCount,
  2,
  'non-selected blocks should keep their sections for switching',
);
selectBflbCoredumpBlock(real, 1);
assert.equal(real.selectedIndex, 1, 'selectBflbCoredumpBlock did not switch blocks');
assert.equal(real.selected, real.blocks[1], 'selected block was not updated');
assert.equal(real.selected.sectionCount, 2, 'selected block section count is wrong');
assert.throws(
  () => selectBflbCoredumpBlock(real, 99),
  /invalid coredump block index/,
);
assert.throws(
  () => parseBflbCoredumpLog('not a coredump log'),
  /no "BFLB COREDUMP" header/,
);

// bugkiller_dump only accepts BFLB COREDUMP v0.0.1.
{
  const data = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32LE(crc32(data));
  const unsupportedVersionLog = [
    '-+-+-+- BFLB COREDUMP v0.0.2 +-+-+-+',
    '------ DATA BEGIN 20000000@00000004@ram ------',
    data.toString('base64'),
    `------ END ${crc.toString('base64')} ------`,
  ].join('\n');
  assert.throws(
    () => parseBflbCoredumpLog(unsupportedVersionLog),
    /no "BFLB COREDUMP" header/,
  );
}

// bugkiller_dump requires exactly the expected number of base64 lines,
// computed from 104 characters per line.
{
  const data = Buffer.from([0x11, 0x22, 0x33, 0x44]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32LE(crc32(data));
  const base64 = data.toString('base64');
  const wrongLineCountLog = [
    '-+-+-+- BFLB COREDUMP v0.0.1 +-+-+-+',
    '------ DATA BEGIN 20000000@00000004@ram ------',
    base64.slice(0, 4),
    base64.slice(4),
    `------ END ${crc.toString('base64')} ------`,
  ].join('\n');
  const parsed = parseBflbCoredumpLog(wrongLineCountLog);
  assert.equal(parsed.count, 1);
  assert.equal(parsed.selected.sectionCount, 0);
  assert.ok(
    parsed.selected.warnings.some((warning) =>
      warning.includes('bad coredump format'),
    ),
    'extra base64 line should invalidate the section',
  );
}

// A damaged section must not stop the remaining sections from being parsed.
{
  const data = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32LE(crc32(data));
  const damagedSectionLog = [
    '-+-+-+- BFLB COREDUMP v0.0.1 +-+-+-+',
    '------ DATA BEGIN 10000000@00000004@broken ------',
    '!!!!',
    '------ END AAAA ------',
    '------ DATA BEGIN 20000000@00000004@good ------',
    data.toString('base64'),
    `------ END ${crc.toString('base64')} ------`,
  ].join('\n');
  const parsed = parseBflbCoredumpLog(damagedSectionLog);
  assert.equal(parsed.selected.sectionCount, 1);
  assert.equal(parsed.selected.sections[0].name, 'good');
  assert.deepEqual([...parsed.selected.sections[0].data], [...data]);
  assert.ok(
    parsed.warnings.some((warning) => warning.includes('broken')),
    'damaged section warning was not recorded',
  );
}

// Text lines such as mcause/mepc/msg/registers are not interpreted.
{
  const data = Buffer.from([0x11, 0x22, 0x33, 0x44]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32LE(crc32(data));
  const textMetadataLog = [
    'mcause 30000003, mepc a0029eec, mtval 00000000',
    'Exception code: 3',
    'msg: Breakpoint',
    'RA:00000000100000a6 SP:0000000020000e00 A0:0000000000000003',
    '-+-+-+- BFLB COREDUMP v0.0.1 +-+-+-+',
    '------ DATA BEGIN 20000000@00000004@ram ------',
    data.toString('base64'),
    `------ END ${crc.toString('base64')} ------`,
  ].join('\n');
  const parsed = parseBflbCoredumpLog(textMetadataLog);
  assert.equal(parsed.selected.sectionCount, 1);
  assert.equal(parsed.crash, undefined);
  assert.equal(parsed.metadata, undefined);
  assert.equal(parsed.registers, undefined);
  assert.ok(
    buildRegisterState(parsed, 64).every((value) => value === 0n),
    'GDB registers must start cleared',
  );
}

// Header-only and all-invalid logs produce the same zero-section block that
// bugkiller_dump would emit; the UI layer decides not to mount it.
{
  const headerOnly = parseBflbCoredumpLog('-+-+-+- BFLB COREDUMP v0.0.1 +-+-+-+');
  assert.equal(headerOnly.count, 1);
  assert.equal(headerOnly.selected.sectionCount, 0);
  assert.throws(
    () => selectBflbCoredumpBlock(headerOnly, 0),
    /has no valid memory sections/,
  );

  const allInvalidLog = [
    '-+-+-+- BFLB COREDUMP v0.0.1 +-+-+-+',
    '------ DATA BEGIN 10000000@00000004@ram ------',
    '!!!!',
    '------ END AAAA ------',
  ].join('\n');
  const allInvalid = parseBflbCoredumpLog(allInvalidLog);
  assert.equal(allInvalid.count, 1);
  assert.equal(allInvalid.selected.sectionCount, 0);
  assert.ok(
    allInvalid.warnings.some((warning) => warning.includes('section ram')),
  );
}

// A log with one valid block and one completely invalid block still parses,
// but the empty block must not be selectable.
{
  const data = Buffer.from([0x11, 0x22, 0x33, 0x44]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32LE(crc32(data));
  const mixedLog = [
    '-+-+-+- BFLB COREDUMP v0.0.1 +-+-+-+',
    '------ DATA BEGIN 20000000@00000004@ram ------',
    data.toString('base64'),
    `------ END ${crc.toString('base64')} ------`,
    '-+-+-+- BFLB COREDUMP v0.0.1 +-+-+-+',
    '------ DATA BEGIN 30000000@00000004@ram ------',
    '!!!!',
    '------ END AAAA ------',
  ].join('\n');
  const parsed = parseBflbCoredumpLog(mixedLog);
  assert.equal(parsed.count, 2);
  assert.equal(parsed.selectedIndex, 0);
  assert.equal(parsed.blocks[1].sectionCount, 0);
  assert.throws(
    () => selectBflbCoredumpBlock(parsed, 1),
    /has no valid memory sections/,
  );
}

// ---------------------------------------------------------------------------
// 2. End-to-end RV64: the parser does not initialize registers, so the test
// sets them manually as in bugKiller's README before using bt.

{
  const { server, log } = await runGdbWithCoredump({
    elfFile: './fixtures/hello.elf',
    logFile: './fixtures/hello-coredump.log',
    programName: 'hello.elf',
    commands: [
      'set $pc = 0x10000056',
      'set $sp = 0x20000e00',
      'set $ra = 0x100000a6',
      'set $s0 = 0x20000e30',
      'set $a0 = 3',
      'set $a1 = 4',
      'info registers pc sp ra s0 a0 a1',
      'bt',
      'x/s 0x20001000',
      'info functions add_numbers',
      'set $sp = 0x20000e10',
      'info registers sp',
    ],
  });
  assert.equal(server.xlen, 64);
  assert.equal(server.flen, 8);
  assert.equal(server.registers.length, 65);
  assert.equal(server.encodeRegisters().length, 65 * 8 * 2);
  assert.equal(server.registers[32], 0x10000056n);
  assert.match(log, /pc\s+0x10000056/);
  assert.match(log, /sp\s+0x20000e00/);
  assert.match(log, /ra\s+0x100000a6/);
  assert.match(log, /s0\s+0x20000e30/);
  assert.match(log, /a0\s+0x3\s+3/);
  assert.match(log, /a1\s+0x4\s+4/);
  assert.match(log, /#0\s+0x[0-9a-f]+ in add_numbers/);
  assert.match(log, /#1\s+0x[0-9a-f]+ in _start/);
  assert.match(log, /coredump-memory!/);
  assert.match(log, /All functions matching regular expression "add_numbers"/);
  assert.match(log, /static int add_numbers\(int, int\)/);
  assert.match(log, /sp\s+0x20000e10/);
}

// ---------------------------------------------------------------------------
// 3. End-to-end RV32: the BL60x/BL616 style single-float ELF needs a 32-bit
// FPU target description, and the RSP packet layout must use 4-byte registers.

{
  const { server, log } = await runGdbWithCoredump({
    elfFile: './fixtures/hello-rv32.elf',
    logFile: './fixtures/hello-rv32-coredump.log',
    programName: 'hello-rv32.elf',
    commands: [
      'show architecture',
      'set $pc = 0x10000056',
      'set $sp = 0x20000e00',
      'set $ra = 0x1000009e',
      'set $s0 = 0x20000e30',
      'set $a0 = 3',
      'set $a1 = 4',
      'info registers pc sp ra s0 a0 a1',
      'bt',
      'x/s 0x20001000',
      'info functions add_numbers',
    ],
  });
  assert.equal(server.xlen, 32);
  assert.equal(server.flen, 4);
  assert.equal(server.registers.length, 65);
  assert.equal(server.encodeRegisters().length, 65 * 4 * 2);
  assert.match(log, /currently "riscv:rv32"/);
  assert.match(log, /pc\s+0x10000056/);
  assert.match(log, /sp\s+0x20000e00/);
  assert.match(log, /ra\s+0x1000009e/);
  assert.match(log, /a0\s+0x3\s+3/);
  assert.match(log, /#0\s+0x[0-9a-f]+ in add_numbers/);
  assert.match(log, /#1\s+0x[0-9a-f]+ in _start/);
  assert.match(log, /coredump-memory!/);
  assert.match(log, /add_numbers/);
}

// RV32 with the double-float ABI uses 4-byte GPRs and 8-byte FP registers;
// the RSP register packet must size each register from the target XML.
{
  const { server, log } = await runGdbWithCoredump({
    elfFile: './fixtures/hello-rv32d.elf',
    logFile: './fixtures/hello-rv32-coredump.log',
    programName: 'hello-rv32d.elf',
    commands: [
      'show architecture',
      'set $pc = 0x10000056',
      'set $sp = 0x20000e00',
      'set $ra = 0x1000009e',
      'set $s0 = 0x20000e30',
      'set $a0 = 3',
      'set $a1 = 4',
      'info registers pc sp ra s0 a0 a1',
      'bt',
      'x/s 0x20001000',
    ],
  });
  assert.equal(server.xlen, 32);
  assert.equal(server.flen, 8);
  assert.equal(server.registers.length, 65);
  assert.equal(server.encodeRegisters().length, (33 * 4 + 32 * 8) * 2);
  assert.match(log, /currently "riscv:rv32"/);
  assert.match(log, /pc\s+0x10000056/);
  assert.match(log, /sp\s+0x20000e00/);
  assert.match(log, /#0\s+0x[0-9a-f]+ in add_numbers/);
  assert.match(log, /#1\s+0x[0-9a-f]+ in _start/);
  assert.match(log, /coredump-memory!/);
}

console.log(
  'PASS coredump test (parser + in-page RSP target + wasm GDB, RV32/RV64)',
);
