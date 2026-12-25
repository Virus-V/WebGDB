// Parser for the BFLB serial coredump log format, following the segment
// extraction rules of the reference bugkiller_dump tool (main.c).  It is
// deliberately independent of the DOM so it can be tested from Node.
//
// Log structure:
//   -+-+-+- BFLB COREDUMP v0.0.1 +-+-+-+
//   ------ DATA BEGIN <addr>@<len>@<name> ------
//   <base64 lines, optionally prefixed by a serial timestamp>
//   ------ END <base64 of little-endian CRC32> ------
//
// bugkiller_dump only extracts raw memory segments.  It does not interpret
// crash registers or other metadata, so neither does this parser.

const B64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = new Int8Array(256).fill(-1);
for (let i = 0; i < B64_ALPHABET.length; i += 1) {
  B64_LOOKUP[B64_ALPHABET.charCodeAt(i)] = i;
}

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let value = i;
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  CRC32_TABLE[i] = value >>> 0;
}

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function decodeBase64(input) {
  const clean = input.replace(/\s+/g, '');
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4) + 3);
  let accumulator = 0;
  let bits = 0;
  let length = 0;
  for (let i = 0; i < clean.length; i += 1) {
    const code = clean.charCodeAt(i);
    if (code === 61 /* = */) {
      break;
    }
    const value = B64_LOOKUP[code];
    if (value < 0) {
      if (code === 9 || code === 10 || code === 13 || code === 32) {
        continue;
      }
      throw new Error('invalid base64 character');
    }
    accumulator = (accumulator << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[length] = (accumulator >>> bits) & 0xff;
      length += 1;
    }
  }
  return out.slice(0, length);
}

const COREDUMP_HEADER_RE =
  /-\+-\+-\+- BFLB COREDUMP v([0-9.]+) \+-\+-\+-\+/;
const COREDUMP_HEADER_RE_GLOBAL =
  /-\+-\+-\+- BFLB COREDUMP v([0-9.]+) \+-\+-\+-\+/g;
const SECTION_BEGIN_RE = /------ DATA BEGIN (.+) ------/;
const SECTION_END_RE = /------ END (.+) ------/;
const SUPPORTED_VERSION = '0.0.1';

// C strtol(text, NULL, 16) followed by assignment to uint32_t.
function parseStrtolHexUint32(text) {
  let source = String(text ?? '').trimStart();
  let sign = 1n;
  if (source[0] === '+' || source[0] === '-') {
    if (source[0] === '-') {
      sign = -1n;
    }
    source = source.slice(1);
  }
  if (source.slice(0, 2).toLowerCase() === '0x') {
    source = source.slice(2);
  }
  const match = /^[0-9a-fA-F]+/.exec(source);
  if (!match) {
    return 0;
  }
  const value = BigInt(`0x${match[0]}`) * sign;
  return Number(value & 0xffffffffn);
}

// Mirror the reference base64decode() input/output sizing and its zero
// default for characters outside the base64 alphabet.
function decodeBugkillerBase64(input, inputLength, outputLenMax) {
  if (inputLength === 0) {
    return new Uint8Array(0);
  }
  if (inputLength % 4 !== 0 || input.length < inputLength) {
    return null;
  }
  let outputLength = (inputLength / 4) * 3;
  if (input[inputLength - 1] === '=') {
    outputLength -= 1;
  }
  if (inputLength > 1 && input[inputLength - 2] === '=') {
    outputLength -= 1;
  }
  if (outputLength < 0 || outputLenMax < outputLength) {
    return null;
  }
  const out = new Uint8Array(outputLength);
  const valueOf = (character) => {
    const code = character.charCodeAt(0);
    if (code >= B64_LOOKUP.length) {
      return 0;
    }
    const value = B64_LOOKUP[code];
    return value < 0 ? 0 : value;
  };
  let outIndex = 0;
  for (let i = 0; i < inputLength; i += 4) {
    const a = input[i] === '=' ? 0 : valueOf(input[i]);
    const b = input[i + 1] === '=' ? 0 : valueOf(input[i + 1]);
    const c = input[i + 2] === '=' ? 0 : valueOf(input[i + 2]);
    const d = input[i + 3] === '=' ? 0 : valueOf(input[i + 3]);
    const triple = (a << 18) | (b << 12) | (c << 6) | d;
    if (outIndex < outputLength) {
      out[outIndex++] = (triple >>> 16) & 0xff;
    }
    if (outIndex < outputLength) {
      out[outIndex++] = (triple >>> 8) & 0xff;
    }
    if (outIndex < outputLength) {
      out[outIndex++] = triple & 0xff;
    }
  }
  return out;
}

function decodeCrc32Base64(input) {
  if (input.length % 4 !== 0) {
    return null;
  }
  const outputLen = (input.length / 4) * 3;
  let expectedLength = outputLen;
  if (input.length > 0 && input[input.length - 1] === '=') {
    expectedLength -= 1;
  }
  if (input.length > 1 && input[input.length - 2] === '=') {
    expectedLength -= 1;
  }
  if (expectedLength !== 4) {
    return null;
  }
  const bytes = decodeBugkillerBase64(input, input.length, 4);
  if (!bytes) {
    return null;
  }
  return new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
}

function sectionLabel(section) {
  return section?.name || `0x${(section?.addr ?? 0).toString(16)}`;
}

function recordSectionWarning(block, section, message) {
  const text = `section ${sectionLabel(section)}: ${message}`;
  if (block) {
    block.warnings.push(text);
  }
  return text;
}

/**
 * Switch the active block of a parsed BFLB log without reparsing it.
 *
 * @param {object} parsed result of parseBflbCoredumpLog
 * @param {number} index zero-based block index
 * @returns {object} the same parsed object with selected/selectedIndex updated
 */
export function selectBflbCoredumpBlock(parsed, index) {
  const blockIndex = Number(index);
  if (
    !Number.isInteger(blockIndex) ||
    blockIndex < 0 ||
    blockIndex >= parsed.blocks.length
  ) {
    throw new Error(`invalid coredump block index: ${index}`);
  }
  const block = parsed.blocks[blockIndex];
  if (block.sectionCount === 0) {
    throw new Error(
      `coredump block ${blockIndex + 1} has no valid memory sections`,
    );
  }
  parsed.selectedIndex = blockIndex;
  parsed.selected = block;
  return parsed;
}

/**
 * Parse one BFLB coredump log.
 *
 * @param {string} text
 * @returns {{
 *   count: number,
 *   selectedIndex: number,
 *   selected: object,
 *   blocks: object[],
 *   coredumps: object[],
 *   warnings: string[]
 * }}
 */
export function parseBflbCoredumpLog(text) {
  // The reference splits with strtok_r(..., "\r\n") after replacing NULs.
  const lines = String(text)
    .replace(/\0/g, ' ')
    .split(/[\r\n]+/);

  const blocks = [];
  const warnings = [];
  let state = 'toInit';
  let splitter = null;
  let currentBlock = null;
  let section = null;
  let base64Content = '';

  const discardSection = (message) => {
    if (currentBlock) {
      const warning = recordSectionWarning(currentBlock, section, message);
      warnings.push(warning);
    }
    section = null;
    base64Content = '';
    state = 'section';
  };

  const startBlock = (version) => {
    currentBlock = {
      index: blocks.length,
      version,
      sections: [],
      addresses: new Set(),
      sectionCount: 0,
      totalBytes: 0,
      warnings: [],
    };
    blocks.push(currentBlock);
    state = 'section';
  };

  for (const line of lines) {
    if (line.length === 0) {
      continue;
    }
    let reprocess = true;
    while (reprocess) {
      reprocess = false;
      switch (state) {
        case 'toInit': {
          splitter = null;
          state = 'init';
          reprocess = true;
          break;
        }
        case 'init': {
          COREDUMP_HEADER_RE_GLOBAL.lastIndex = 0;
          let match;
          while ((match = COREDUMP_HEADER_RE_GLOBAL.exec(line)) !== null) {
            if (match.index > 0) {
              splitter = line[match.index - 1];
            }
            if (match[1] === SUPPORTED_VERSION) {
              startBlock(match[1]);
            }
          }
          break;
        }
        case 'section': {
          const begin = SECTION_BEGIN_RE.exec(line);
          if (begin) {
            const attrs = begin[1].split('@');
            const addr = parseStrtolHexUint32(attrs[0]);
            const length = parseStrtolHexUint32(attrs[1]);
            const base64Length = Math.floor((length + 2) / 3) * 4;
            section = {
              addr: BigInt(addr),
              length,
              name: attrs[2] ?? '',
              base64Length,
              remainingLines: Math.floor((base64Length + 103) / 104),
            };
            base64Content = '';
            state = 'dump';
            break;
          }
          if (COREDUMP_HEADER_RE.test(line)) {
            state = 'toInit';
            reprocess = true;
          }
          break;
        }
        case 'dump': {
          const end = SECTION_END_RE.exec(line);
          if (!section) {
            state = 'section';
            break;
          }
          if (end) {
            if (section.remainingLines > 0) {
              discardSection('bad coredump section!');
              break;
            }
            if (base64Content.length !== section.base64Length) {
              discardSection('bad decode data');
              break;
            }
            const data = decodeBugkillerBase64(
              base64Content,
              section.base64Length,
              section.length,
            );
            if (!data || data.length !== section.length) {
              discardSection('bad decode data');
              break;
            }
            const expectedCrc = decodeCrc32Base64(end[1]);
            if (expectedCrc === null) {
              discardSection('bad crc32');
              break;
            }
            const actualCrc = crc32(data);
            if (actualCrc !== expectedCrc) {
              discardSection('crc32 mismatch!');
              break;
            }
            const addressKey = section.addr.toString(16);
            if (currentBlock.addresses.has(addressKey)) {
              const warning = recordSectionWarning(
                currentBlock,
                section,
                `Duplicate Address: 0x${addressKey}`,
              );
              warnings.push(warning);
            } else {
              currentBlock.addresses.add(addressKey);
              currentBlock.sections.push({
                addr: section.addr,
                length: section.length,
                name: section.name,
                data,
              });
              currentBlock.totalBytes += data.length;
              currentBlock.sectionCount += 1;
            }
            section = null;
            base64Content = '';
            state = 'section';
            break;
          }
          if (section.remainingLines === 0) {
            discardSection('bad coredump format!');
            break;
          }
          section.remainingLines -= 1;
          let payload = line;
          if (splitter !== null) {
            const index = line.lastIndexOf(splitter);
            if (index >= 0) {
              payload = line.slice(index + 1);
            }
          }
          if (base64Content.length + payload.length > section.base64Length) {
            discardSection('section base64 too long');
            break;
          }
          base64Content += payload;
          break;
        }
        default:
          break;
      }
    }
  }

  if (section) {
    const warning = recordSectionWarning(
      currentBlock,
      section,
      'trailing incomplete section ignored',
    );
    warnings.push(warning);
  }

  if (blocks.length === 0) {
    throw new Error(
      'not a BFLB coredump log (no "BFLB COREDUMP" header found)',
    );
  }

  for (const block of blocks) {
    block.sections.sort((a, b) =>
      a.addr < b.addr ? -1 : a.addr > b.addr ? 1 : 0,
    );
  }

  let selectedIndex = 0;
  for (let i = 1; i < blocks.length; i += 1) {
    const a = blocks[i];
    const b = blocks[selectedIndex];
    if (
      a.totalBytes > b.totalBytes ||
      (a.totalBytes === b.totalBytes && a.sectionCount > b.sectionCount)
    ) {
      selectedIndex = i;
    }
  }
  const summaries = blocks.map((block) => ({
    index: block.index,
    version: block.version,
    sectionCount: block.sectionCount,
    totalBytes: block.totalBytes,
    warnings: block.warnings,
  }));

  return {
    count: blocks.length,
    selectedIndex,
    selected: blocks[selectedIndex],
    blocks,
    coredumps: summaries,
    warnings,
  };
}

/**
 * Registers are not present in the coredump log format handled by
 * bugkiller_dump; the debugger starts with all registers cleared.
 */
export function buildRegisterState(parsed, xlen = 32) {
  return Array.from({ length: 33 }, () => 0n);
}
