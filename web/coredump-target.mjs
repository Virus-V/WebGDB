import { buildRegisterState } from './coredump.mjs';

// Minimal ELF program-header loader for the coredump target.  GDB itself needs
// the uploaded ELF for symbols; the RSP target also serves its PT_LOAD bytes so
// code in flash remains readable even when the coredump only contains RAM.
export function parseElfInfo(elfBytes) {
  if (!(elfBytes instanceof Uint8Array)) {
    elfBytes = new Uint8Array(elfBytes);
  }
  if (elfBytes.length < 52) {
    throw new Error('ELF file is too short');
  }
  if (
    elfBytes[0] !== 0x7f ||
    elfBytes[1] !== 0x45 ||
    elfBytes[2] !== 0x4c ||
    elfBytes[3] !== 0x46
  ) {
    throw new Error('not an ELF file');
  }
  const elfClass = elfBytes[4];
  const elfData = elfBytes[5];
  if (elfClass !== 1 && elfClass !== 2) {
    throw new Error(`unsupported ELF class ${elfClass}`);
  }
  if (elfData !== 1) {
    throw new Error('big-endian ELF is not supported');
  }
  const xlen = elfClass === 1 ? 32 : 64;
  const view = new DataView(
    elfBytes.buffer,
    elfBytes.byteOffset,
    elfBytes.byteLength,
  );
  const machine = view.getUint16(18, true);
  if (machine !== 243) {
    throw new Error(`ELF machine ${machine} is not RISC-V`);
  }

  let entry;
  let phoff;
  let phentsize;
  let phnum;
  let flags;
  if (elfClass === 1) {
    entry = BigInt(view.getUint32(24, true));
    phoff = Number(view.getUint32(28, true));
    flags = view.getUint32(36, true);
    phentsize = view.getUint16(42, true);
    phnum = view.getUint16(44, true);
  } else {
    entry = view.getBigUint64(24, true);
    phoff = Number(view.getBigUint64(32, true));
    flags = view.getUint32(48, true);
    phentsize = view.getUint16(54, true);
    phnum = view.getUint16(56, true);
  }
  const floatAbi = flags & 0x6;
  let flen;
  if (floatAbi === 0) {
    flen = 0;
  } else if (floatAbi === 2) {
    flen = 4;
  } else if (floatAbi === 4) {
    flen = 8;
  } else {
    throw new Error('quad-float RISC-V ELF is not supported');
  }

  const segments = [];
  for (let i = 0; i < phnum; i += 1) {
    const offset = phoff + i * phentsize;
    if (offset + phentsize > elfBytes.length) {
      break;
    }
    const pType = view.getUint32(offset, true);
    if (pType !== 1 /* PT_LOAD */) {
      continue;
    }
    let pOffset;
    let pVaddr;
    let pFilesz;
    let pMemsz;
    if (elfClass === 1) {
      pOffset = view.getUint32(offset + 4, true);
      pVaddr = BigInt(view.getUint32(offset + 8, true));
      pFilesz = view.getUint32(offset + 16, true);
      pMemsz = view.getUint32(offset + 20, true);
    } else {
      pOffset = Number(view.getBigUint64(offset + 8, true));
      pVaddr = view.getBigUint64(offset + 16, true);
      pFilesz = Number(view.getBigUint64(offset + 32, true));
      pMemsz = view.getBigUint64(offset + 40, true);
    }
    pFilesz = Number(pFilesz);
    if (pFilesz > 0) {
      if (pOffset + pFilesz > elfBytes.length) {
        throw new Error('ELF PT_LOAD segment extends past end of file');
      }
      segments.push({
        addr: pVaddr,
        data: elfBytes.subarray(pOffset, pOffset + pFilesz),
        size: BigInt(pFilesz),
        priority: 1,
      });
    }
    const memsz = BigInt(pMemsz);
    const filesz = BigInt(pFilesz);
    if (memsz > filesz) {
      segments.push({
        addr: pVaddr + filesz,
        data: null,
        size: memsz - filesz,
        priority: 0,
      });
    }
  }

  return {
    xlen,
    flen,
    entry,
    machine,
    segments,
  };
}

export class MemoryImage {
  constructor() {
    this.segments = [];
    this.writes = [];
  }

  addSegment(start, data, { priority = 0, size = null } = {}) {
    const addr = BigInt(start);
    if (data) {
      this.segments.push({
        addr,
        data,
        size: BigInt(data.length),
        priority,
      });
    } else {
      this.segments.push({
        addr,
        data: null,
        size: BigInt(size),
        priority,
      });
    }
  }

  write(addr, bytes) {
    this.writes.push({
      addr: BigInt(addr),
      data: bytes,
      size: BigInt(bytes.length),
      priority: 3,
    });
  }

  read(addr, length) {
    if (length < 0 || length > 1 << 20) {
      return null;
    }
    const start = BigInt(addr);
    const end = start + BigInt(length);
    const result = new Uint8Array(length);
    const covered = new Uint8Array(length);

    const apply = (segment) => {
      const segmentEnd = segment.addr + segment.size;
      const lo = start > segment.addr ? start : segment.addr;
      const hi = end < segmentEnd ? end : segmentEnd;
      if (lo >= hi) {
        return;
      }
      const sourceOffset = Number(lo - segment.addr);
      const targetOffset = Number(lo - start);
      const size = Number(hi - lo);
      if (segment.data) {
        result.set(
          segment.data.subarray(sourceOffset, sourceOffset + size),
          targetOffset,
        );
      }
      covered.fill(1, targetOffset, targetOffset + size);
    };

    const sorted = this.segments.slice().sort((a, b) => a.priority - b.priority);
    for (const segment of sorted) {
      apply(segment);
    }
    for (const write of this.writes) {
      apply(write);
    }
    for (let i = 0; i < covered.length; i += 1) {
      if (!covered[i]) {
        return null;
      }
    }
    return result;
  }
}

function hexByte(value) {
  return value.toString(16).padStart(2, '0');
}

function escapeRsp(bytes) {
  const out = [];
  for (const byte of bytes) {
    if (byte === 0x23 || byte === 0x24 || byte === 0x2a || byte === 0x7d) {
      out.push(0x7d, byte ^ 0x20);
    } else {
      out.push(byte);
    }
  }
  return Uint8Array.from(out);
}

function bytesToLatin1(bytes) {
  let result = '';
  for (let offset = 0; offset < bytes.length; offset += 4096) {
    result += String.fromCharCode(
      ...bytes.subarray(offset, Math.min(bytes.length, offset + 4096)),
    );
  }
  return result;
}

function stringToBytes(text) {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    bytes[i] = text.charCodeAt(i) & 0xff;
  }
  return bytes;
}

function buildTargetXml(xlen, flen) {
  const bits = xlen === 64 ? 64 : 32;
  const registers = [
    ['zero', 'int'],
    ['ra', 'code_ptr'],
    ['sp', 'data_ptr'],
    ['gp', 'data_ptr'],
    ['tp', 'data_ptr'],
    ['t0', 'int'],
    ['t1', 'int'],
    ['t2', 'int'],
    ['fp', 'data_ptr'],
    ['s1', 'int'],
    ['a0', 'int'],
    ['a1', 'int'],
    ['a2', 'int'],
    ['a3', 'int'],
    ['a4', 'int'],
    ['a5', 'int'],
    ['a6', 'int'],
    ['a7', 'int'],
    ['s2', 'int'],
    ['s3', 'int'],
    ['s4', 'int'],
    ['s5', 'int'],
    ['s6', 'int'],
    ['s7', 'int'],
    ['s8', 'int'],
    ['s9', 'int'],
    ['s10', 'int'],
    ['s11', 'int'],
    ['t3', 'int'],
    ['t4', 'int'],
    ['t5', 'int'],
    ['t6', 'int'],
    ['pc', 'code_ptr'],
  ];
  const lines = [
    '<?xml version="1.0"?>',
    '<!DOCTYPE target SYSTEM "gdb-target.dtd">',
    '<target version="1.0">',
    `  <architecture>riscv:rv${bits}</architecture>`,
    '  <feature name="org.gnu.gdb.riscv.cpu">',
  ];
  registers.forEach(([name, type], index) => {
    const regnum = name === 'pc' ? 32 : index;
    lines.push(
      `    <reg name="${name}" bitsize="${bits}" type="${type}" regnum="${regnum}"/>`,
    );
  });
  lines.push('  </feature>');
  if (flen > 0) {
    lines.push('  <feature name="org.gnu.gdb.riscv.fpu">');
    if (flen === 8) {
      lines.push('    <union id="riscv_double">');
      lines.push('      <field name="float" type="ieee_single"/>');
      lines.push('      <field name="double" type="ieee_double"/>');
      lines.push('    </union>');
    }
    const fpNames = [
      'ft0', 'ft1', 'ft2', 'ft3', 'ft4', 'ft5', 'ft6', 'ft7',
      'fs0', 'fs1', 'fa0', 'fa1', 'fa2', 'fa3', 'fa4', 'fa5',
      'fa6', 'fa7', 'fs2', 'fs3', 'fs4', 'fs5', 'fs6', 'fs7',
      'fs8', 'fs9', 'fs10', 'fs11', 'ft8', 'ft9', 'ft10', 'ft11',
    ];
    fpNames.forEach((name, index) => {
      lines.push(
        `    <reg name="${name}" bitsize="${flen * 8}" type="${flen === 8 ? 'riscv_double' : 'ieee_single'}" regnum="${33 + index}"/>`,
      );
    });
    lines.push('  </feature>');
  }
  lines.push('</target>', '');
  return lines.join('\n');
}

export class CoredumpRspServer {
  constructor({ parsed, elfBytes, onSend = null }) {
    this.onSend = onSend;
    this.receiveBuffer = new Uint8Array(0);
    this.ackMode = true;

    const elf = parseElfInfo(elfBytes);
    this.elf = elf;
    this.xlen = elf.xlen;
    this.architecture = `riscv:rv${elf.xlen}`;
    this.flen = elf.flen;
    this.targetXml = buildTargetXml(elf.xlen, elf.flen);
    this.memory = new MemoryImage();

    for (const section of parsed.selected.sections) {
      this.memory.addSegment(section.addr, section.data, { priority: 2 });
    }
    for (const segment of elf.segments) {
      if (segment.data) {
        this.memory.addSegment(segment.addr, segment.data, {
          priority: segment.priority,
        });
      } else {
        this.memory.addSegment(segment.addr, null, {
          priority: segment.priority,
          size: segment.size,
        });
      }
    }

    this.registers = buildRegisterState(parsed, elf.xlen);
    if (elf.flen > 0) {
      this.registers.push(...Array.from({ length: 32 }, () => 0n));
    }
    // The log format handled by bugkiller_dump does not carry the stop
    // reason.  Use the same neutral SIGINT stop signal as bugKiller's
    // initial snapshot reply instead of guessing an exception cause.
    this.stopSignal = 2;
    this.snapshot = parsed;
  }

  setSender(callback) {
    this.onSend = callback;
  }

  sendRaw(bytes) {
    if (this.onSend) {
      this.onSend(bytes);
    }
  }

  sendPacket(payload) {
    const raw =
      typeof payload === 'string' ? stringToBytes(payload) : payload;
    const escaped = escapeRsp(raw);
    let checksum = 0;
    for (const byte of escaped) {
      checksum = (checksum + byte) & 0xff;
    }
    const packet = new Uint8Array(escaped.length + 4);
    packet[0] = 0x24; // $
    packet.set(escaped, 1);
    packet[packet.length - 3] = 0x23; // #
    packet[packet.length - 2] = hexByte(checksum).charCodeAt(0);
    packet[packet.length - 1] = hexByte(checksum).charCodeAt(1);
    this.sendRaw(packet);
  }

  sendAck(ok) {
    if (this.ackMode) {
      this.sendRaw(Uint8Array.of(ok ? 0x2b : 0x2d));
    }
  }

  receive(chunk) {
    if (!chunk || chunk.length === 0) {
      return;
    }
    if (!(chunk instanceof Uint8Array)) {
      chunk = Uint8Array.from(chunk);
    }
    const combined = new Uint8Array(this.receiveBuffer.length + chunk.length);
    combined.set(this.receiveBuffer, 0);
    combined.set(chunk, this.receiveBuffer.length);

    let offset = 0;
    let keepFrom = combined.length;
    while (offset < combined.length) {
      const start = combined.indexOf(0x24, offset);
      if (start < 0) {
        keepFrom = combined.length;
        break;
      }

      let cursor = start + 1;
      let hash = -1;
      while (cursor < combined.length) {
        const byte = combined[cursor];
        if (byte === 0x7d) {
          cursor += 2;
          continue;
        }
        if (byte === 0x23) {
          hash = cursor;
          break;
        }
        cursor += 1;
      }
      if (hash < 0) {
        keepFrom = start;
        break;
      }
      if (hash + 2 >= combined.length) {
        keepFrom = start;
        break;
      }
      const expected = Number.parseInt(
        String.fromCharCode(combined[hash + 1], combined[hash + 2]),
        16,
      );
      let checksum = 0;
      for (let i = start + 1; i < hash; i += 1) {
        checksum = (checksum + combined[i]) & 0xff;
      }
      if (!Number.isFinite(expected) || checksum !== expected) {
        this.sendAck(false);
        offset = hash + 3;
        keepFrom = offset;
        continue;
      }

      const raw = combined.subarray(start + 1, hash);
      const decoded = [];
      for (let i = 0; i < raw.length; i += 1) {
        if (raw[i] === 0x7d) {
          decoded.push(raw[i + 1] ^ 0x20);
          i += 1;
        } else {
          decoded.push(raw[i]);
        }
      }
      this.sendAck(true);
      this.processPacket(Uint8Array.from(decoded));
      offset = hash + 3;
      keepFrom = offset;
    }

    this.receiveBuffer = combined.slice(keepFrom);
  }

  stopReply() {
    return `T${hexByte(this.stopSignal)}`;
  }

  processPacket(packet) {
    const text = bytesToLatin1(packet);
    if (!text) {
      this.sendPacket('');
      return;
    }

    if (text.startsWith('qSupported')) {
      this.sendPacket(
        'PacketSize=4000;qXfer:features:read+;swbreak+;hwbreak+;qRelocInsn-;vContSupported-',
      );
      return;
    }

    if (text.startsWith('qXfer:features:read:')) {
      const rest = text.slice('qXfer:features:read:'.length);
      const colon = rest.indexOf(':');
      if (colon < 0) {
        this.sendPacket('E00');
        return;
      }
      const annex = rest.slice(0, colon);
      const range = rest.slice(colon + 1).split(',');
      if (annex !== 'target.xml' || range.length !== 2) {
        this.sendPacket('E00');
        return;
      }
      const offset = Number.parseInt(range[0], 16);
      const length = Number.parseInt(range[1], 16);
      if (
        !Number.isFinite(offset) ||
        !Number.isFinite(length) ||
        offset < 0 ||
        length < 0
      ) {
        this.sendPacket('E00');
        return;
      }
      const xml = stringToBytes(this.targetXml);
      const data = xml.subarray(offset, offset + length);
      const more = offset + data.length < xml.length;
      const response = new Uint8Array(data.length + 1);
      response[0] = more ? 0x6d /* m */ : 0x6c /* l */;
      response.set(data, 1);
      this.sendPacket(response);
      return;
    }

    if (text === '?') {
      this.sendPacket(this.stopReply());
      return;
    }
    if (text === 'qC') {
      this.sendPacket('QC1');
      return;
    }
    if (text === 'qfThreadInfo') {
      this.sendPacket('m1');
      return;
    }
    if (text === 'qsThreadInfo') {
      this.sendPacket('l');
      return;
    }
    if (text === 'qAttached') {
      this.sendPacket('1');
      return;
    }
    if (text === 'qOffsets') {
      this.sendPacket('');
      return;
    }
    if (text === 'g') {
      this.sendPacket(this.encodeRegisters());
      return;
    }
    if (text.startsWith('G')) {
      this.setAllRegisters(text.slice(1));
      this.sendPacket('OK');
      return;
    }
    if (text.startsWith('p')) {
      const index = Number.parseInt(text.slice(1), 16);
      if (!Number.isFinite(index) || index < 0 || index >= this.registers.length) {
        this.sendPacket('E01');
        return;
      }
      this.sendPacket(this.encodeRegister(index));
      return;
    }
    if (text.startsWith('P')) {
      const match = text.match(/^P([0-9a-fA-F]+)=([0-9a-fA-F]+)$/);
      if (!match) {
        this.sendPacket('E01');
        return;
      }
      const index = Number.parseInt(match[1], 16);
      if (index < 0 || index >= this.registers.length) {
        this.sendPacket('E01');
        return;
      }
      this.registers[index] = this.decodeRegister(match[2], index);
      this.registers[0] = 0n;
      this.sendPacket('OK');
      return;
    }
    if (text.startsWith('m')) {
      const match = text.match(/^m([0-9a-fA-F]+),([0-9a-fA-F]+)$/);
      if (!match) {
        this.sendPacket('E01');
        return;
      }
      const addr = BigInt(`0x${match[1]}`);
      const length = Number.parseInt(match[2], 16);
      const data = this.memory.read(addr, length);
      if (!data) {
        this.sendPacket('E0A');
        return;
      }
      let hex = '';
      for (const byte of data) {
        hex += hexByte(byte);
      }
      this.sendPacket(hex);
      return;
    }
    if (text.startsWith('M')) {
      const match = text.match(/^M([0-9a-fA-F]+),([0-9a-fA-F]+):([0-9a-fA-F]*)$/);
      if (!match) {
        this.sendPacket('E01');
        return;
      }
      const addr = BigInt(`0x${match[1]}`);
      const length = Number.parseInt(match[2], 16);
      if (match[3].length !== length * 2) {
        this.sendPacket('E01');
        return;
      }
      const bytes = new Uint8Array(length);
      for (let i = 0; i < length; i += 1) {
        bytes[i] = Number.parseInt(match[3].slice(i * 2, i * 2 + 2), 16);
      }
      this.memory.write(addr, bytes);
      this.sendPacket('OK');
      return;
    }
    if (text.startsWith('X')) {
      const colon = text.indexOf(':');
      if (colon < 0) {
        this.sendPacket('E01');
        return;
      }
      const prefix = text.slice(0, colon);
      const match = prefix.match(/^X([0-9a-fA-F]+),([0-9a-fA-F]+)$/);
      if (!match) {
        this.sendPacket('E01');
        return;
      }
      const addr = BigInt(`0x${match[1]}`);
      const length = Number.parseInt(match[2], 16);
      const bytes = Uint8Array.from(text.slice(colon + 1), (char) =>
        char.charCodeAt(0),
      );
      if (bytes.length !== length) {
        this.sendPacket('E01');
        return;
      }
      this.memory.write(addr, bytes);
      this.sendPacket('OK');
      return;
    }
    if (text.startsWith('Z') || text.startsWith('z')) {
      this.sendPacket('OK');
      return;
    }
    if (text.startsWith('H')) {
      this.sendPacket('OK');
      return;
    }
    if (text.startsWith('T')) {
      this.sendPacket('OK');
      return;
    }
    if (
      text === 'c' ||
      text === 's' ||
      text.startsWith('vCont;') ||
      text.startsWith('C') ||
      text.startsWith('S')
    ) {
      this.sendPacket(this.stopReply());
      return;
    }
    if (text === 'D' || text.startsWith('vKill')) {
      this.sendPacket('OK');
      return;
    }
    if (text === 'k') {
      this.sendPacket('OK');
      return;
    }
    if (
      text === 'vMustReplyEmpty' ||
      text === 'qTStatus' ||
      text === 'qSymbol::' ||
      text.startsWith('qXfer:')
    ) {
      this.sendPacket('');
      return;
    }
    // Unsupported q/Q/v queries are allowed to return an empty packet.
    if (/^[qQv]/.test(text)) {
      this.sendPacket('');
      return;
    }
    this.sendPacket('');
  }

  registerWidth(index) {
    // flen is in bytes (0/4/8) and xlen is in bits.
    return this.flen > 0 && index >= 33 ? this.flen : this.xlen / 8;
  }

  decodeRegister(hex, index = 0) {
    const width = this.registerWidth(index);
    const bytes = new Uint8Array(width);
    const text = hex.slice(0, width * 2).padEnd(width * 2, '0');
    for (let i = 0; i < width; i += 1) {
      bytes[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16);
    }
    let value = 0n;
    for (let i = 0; i < width; i += 1) {
      value |= BigInt(bytes[i]) << BigInt(i * 8);
    }
    return value & ((1n << BigInt(width * 8)) - 1n);
  }

  encodeRegister(index) {
    const width = this.registerWidth(index);
    let hex = '';
    const mask = (1n << BigInt(width * 8)) - 1n;
    const value = this.registers[index] & mask;
    for (let i = 0; i < width; i += 1) {
      hex += hexByte(Number((value >> BigInt(i * 8)) & 0xffn));
    }
    return hex;
  }

  encodeRegisters() {
    let result = '';
    for (let i = 0; i < this.registers.length; i += 1) {
      result += this.encodeRegister(i);
    }
    return result;
  }

  setAllRegisters(hex) {
    let offset = 0;
    for (let i = 0; i < this.registers.length; i += 1) {
      const chars = this.registerWidth(i) * 2;
      if (offset + chars > hex.length) {
        return;
      }
      this.registers[i] = this.decodeRegister(
        hex.slice(offset, offset + chars),
        i,
      );
      offset += chars;
    }
    this.registers[0] = 0n;
  }
}
