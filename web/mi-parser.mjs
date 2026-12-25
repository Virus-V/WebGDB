// Parser for GDB/MI output records.  GDB always emits its records with a
// leading token (optional), an indicator character and a small result grammar:
//
//   [token] "^" class ( "," name "=" value )*   result record
//   [token] "*" class ( "," name "=" value )*   async record (*/+ /=)
//   "~" c-string | "@" c-string | "&" c-string  stream record
//   "(gdb) "                                    prompt
//
// The parser is deliberately independent of the DOM so it can be exercised
// directly from Node.

const PROMPT_RE = /^\(gdb\)\s*$/;

function isRecordPrefix(ch) {
  return (
    ch === '^' ||
    ch === '*' ||
    ch === '+' ||
    ch === '=' ||
    ch === '~' ||
    ch === '@' ||
    ch === '&'
  );
}

function parseCString(text, start) {
  if (text[start] !== '"') {
    throw new Error(`expected MI c-string at ${start}`);
  }
  let i = start + 1;
  let value = '';
  while (i < text.length) {
    let ch = text[i];
    i += 1;
    if (ch === '"') {
      return { value, next: i };
    }
    if (ch !== '\\') {
      value += ch;
      continue;
    }
    if (i >= text.length) {
      break;
    }
    ch = text[i];
    i += 1;
    switch (ch) {
      case 'a':
        value += '\x07';
        break;
      case 'b':
        value += '\b';
        break;
      case 'f':
        value += '\f';
        break;
      case 'n':
        value += '\n';
        break;
      case 'r':
        value += '\r';
        break;
      case 't':
        value += '\t';
        break;
      case 'v':
        value += '\v';
        break;
      case '\\':
      case '"':
      case "'":
        value += ch;
        break;
      case 'x': {
        let digits = '';
        while (
          digits.length < 2 &&
          i < text.length &&
          /[0-9a-fA-F]/.test(text[i])
        ) {
          digits += text[i];
          i += 1;
        }
        if (!digits) {
          value += 'x';
        } else {
          value += String.fromCharCode(Number.parseInt(digits, 16));
        }
        break;
      }
      default:
        if (/[0-7]/.test(ch)) {
          let digits = ch;
          while (
            digits.length < 3 &&
            i < text.length &&
            /[0-7]/.test(text[i])
          ) {
            digits += text[i];
            i += 1;
          }
          value += String.fromCharCode(Number.parseInt(digits, 8));
        } else {
          value += ch;
        }
        break;
    }
  }
  throw new Error('unterminated MI c-string');
}

function skipWhitespace(text, start) {
  let i = start;
  while (i < text.length && /\s/.test(text[i])) {
    i += 1;
  }
  return i;
}

function parseValue(text, start) {
  let i = skipWhitespace(text, start);
  const ch = text[i];
  if (ch === '"') {
    const parsed = parseCString(text, i);
    return { value: parsed.value, next: parsed.next };
  }
  if (ch === '{') {
    i += 1;
    const result = {};
    i = skipWhitespace(text, i);
    if (text[i] === '}') {
      return { value: result, next: i + 1 };
    }
    while (i < text.length) {
      const field = parseField(text, i, '}');
      result[field.name] = field.value;
      i = skipWhitespace(text, field.next);
      if (text[i] === ',') {
        i += 1;
        continue;
      }
      if (text[i] === '}') {
        return { value: result, next: i + 1 };
      }
      throw new Error(`expected ',' or '}' in MI tuple at ${i}`);
    }
    throw new Error('unterminated MI tuple');
  }
  if (ch === '[') {
    i += 1;
    const result = [];
    i = skipWhitespace(text, i);
    if (text[i] === ']') {
      return { value: result, next: i + 1 };
    }
    while (i < text.length) {
      const element = parseListElement(text, i);
      result.push(element.value);
      i = skipWhitespace(text, element.next);
      if (text[i] === ',') {
        i += 1;
        continue;
      }
      if (text[i] === ']') {
        return { value: result, next: i + 1 };
      }
      throw new Error(`expected ',' or ']' in MI list at ${i}`);
    }
    throw new Error('unterminated MI list');
  }
  // GDB/MI normally quotes constants.  Accept bare values for robustness.
  let end = i;
  while (end < text.length && !/[,}\]\s=]/.test(text[end])) {
    end += 1;
  }
  if (end === i) {
    throw new Error(`expected MI value at ${i}`);
  }
  return { value: text.slice(i, end), next: end };
}

function parseListElement(text, start) {
  let i = skipWhitespace(text, start);
  const ch = text[i];
  if (ch === '"' || ch === '{' || ch === '[') {
    return parseValue(text, i);
  }
  // GDB/MI lists often use result entries such as [frame={...},frame={...}]
  // rather than plain tuples.  Preserve those names as one-key objects.
  let end = i;
  while (end < text.length && !/[,}\]\s=]/.test(text[end])) {
    end += 1;
  }
  let next = skipWhitespace(text, end);
  if (text[next] === '=') {
    const field = parseField(text, i, ']');
    return {
      value: { [field.name]: field.value },
      next: field.next,
    };
  }
  return parseValue(text, i);
}

function parseField(text, start, terminator) {
  let i = skipWhitespace(text, start);
  const nameStart = i;
  while (
    i < text.length &&
    text[i] !== '=' &&
    text[i] !== ',' &&
    text[i] !== terminator
  ) {
    i += 1;
  }
  if (text[i] !== '=') {
    throw new Error(`expected '=' in MI result at ${i}`);
  }
  const name = text.slice(nameStart, i).trim();
  if (!name) {
    throw new Error(`empty MI result name at ${nameStart}`);
  }
  i += 1;
  const parsed = parseValue(text, i);
  return { name, value: parsed.value, next: parsed.next };
}

function parseFields(text, start, terminator = null) {
  const data = {};
  let i = skipWhitespace(text, start);
  while (i < text.length) {
    if (terminator !== null && text[i] === terminator) {
      return { data, next: i + 1 };
    }
    const field = parseField(text, i, terminator);
    data[field.name] = field.value;
    i = skipWhitespace(text, field.next);
    if (i >= text.length) {
      break;
    }
    if (text[i] === ',') {
      i += 1;
      i = skipWhitespace(text, i);
      continue;
    }
    if (terminator !== null && text[i] === terminator) {
      return { data, next: i + 1 };
    }
    if (terminator === null) {
      throw new Error(`unexpected character after MI result at ${i}`);
    }
    throw new Error(`expected ',' or '${terminator}' in MI results at ${i}`);
  }
  if (terminator !== null) {
    throw new Error(`unterminated MI results, expected '${terminator}'`);
  }
  return { data, next: i };
}

/**
 * Parse one complete MI record line without the trailing newline.
 *
 * Returns an object with one of these shapes:
 *   { type: 'prompt', prompt }
 *   { type: 'stream', token, stream: 'console'|'target'|'log', text }
 *   { type: 'result', token, class, data }
 *   { type: 'async', token, kind: '*'|'+'|'=', class, data }
 *   { type: 'unknown', line }
 */
export function parseMiLine(rawLine) {
  const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  if (PROMPT_RE.test(line)) {
    return { type: 'prompt', prompt: line };
  }
  if (!line) {
    return null;
  }

  let i = 0;
  while (i < line.length && /\d/.test(line[i])) {
    i += 1;
  }
  const token = i > 0 ? line.slice(0, i) : null;
  if (!isRecordPrefix(line[i])) {
    // A bare line can happen for diagnostics printed before MI takes over.
    return { type: 'unknown', line };
  }
  const indicator = line[i];
  i += 1;

  if (indicator === '~' || indicator === '@' || indicator === '&') {
    try {
      const parsed = parseCString(line, skipWhitespace(line, i));
      return {
        type: 'stream',
        token,
        stream:
          indicator === '~'
            ? 'console'
            : indicator === '@'
              ? 'target'
              : 'log',
        text: parsed.value,
      };
    } catch (error) {
      return { type: 'unknown', line, error };
    }
  }

  const comma = line.indexOf(',', i);
  const classEnd = comma >= 0 ? comma : line.length;
  const resultClass = line.slice(i, classEnd).trim();
  if (!resultClass) {
    return { type: 'unknown', line };
  }
  let data = {};
  if (comma >= 0) {
    try {
      data = parseFields(line, comma + 1).data;
    } catch (error) {
      return { type: 'unknown', line, error };
    }
  }

  if (indicator === '^') {
    return { type: 'result', token, class: resultClass, data };
  }
  return {
    type: 'async',
    token,
    kind: indicator,
    class: resultClass,
    data,
  };
}

/**
 * Incremental MI output parser.  Feed decoded stdout chunks to feed(); the
 * callback receives parsed records.  Output is line-oriented, except that a
 * prompt may arrive without a trailing newline.
 */
export class MiParser {
  constructor(onRecord) {
    this.onRecord = onRecord;
    this.buffer = '';
  }

  feed(text) {
    if (!text) {
      return;
    }
    this.buffer += text;
    let newline;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      const record = parseMiLine(line);
      if (record) {
        this.onRecord(record);
      }
    }
    if (PROMPT_RE.test(this.buffer)) {
      const record = { type: 'prompt', prompt: this.buffer };
      this.buffer = '';
      this.onRecord(record);
    }
  }

  reset() {
    this.buffer = '';
  }
}
