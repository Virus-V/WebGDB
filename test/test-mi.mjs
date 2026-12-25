// Offline tests for the GDB/MI3 parser and the serialized MI session used by
// the debugger UI.
//
// Run: node test/test-mi.mjs

import assert from 'node:assert/strict';
import { parseMiLine, MiParser } from '../web/mi-parser.mjs';
import {
  MiSession,
  miQuote,
  miConsoleCommand,
  miCompleteCommand,
} from '../web/mi-session.mjs';

// ---------------------------------------------------------------------------
// Parser

const result = parseMiLine(
  '12^done,stack=[frame={level="0",addr="0x10000056",func="add_numbers",' +
    'args=[{name="a",value="3"},{name="b",value="4"}]}],' +
    'text="quote: \\" backslash: \\\\ newline: \\n"',
);
assert.equal(result.type, 'result');
assert.equal(result.token, '12');
assert.equal(result.class, 'done');
assert.equal(result.data.stack.length, 1);
const frame = result.data.stack[0].frame;
assert.equal(frame.level, '0');
assert.equal(frame.addr, '0x10000056');
assert.equal(frame.func, 'add_numbers');
assert.equal(frame.args[0].name, 'a');
assert.equal(frame.args[0].value, '3');
assert.equal(frame.args[1].value, '4');
assert.equal(result.data.text, 'quote: " backslash: \\ newline: \n');

const stopped = parseMiLine(
  '*stopped,reason="breakpoint-hit",bkptno="1",frame={level="0",addr="0x10000064"}',
);
assert.equal(stopped.type, 'async');
assert.equal(stopped.kind, '*');
assert.equal(stopped.class, 'stopped');
assert.equal(stopped.data.reason, 'breakpoint-hit');
assert.equal(stopped.data.frame.addr, '0x10000064');

const running = parseMiLine('7^running');
assert.equal(running.type, 'result');
assert.equal(running.token, '7');
assert.equal(running.class, 'running');
assert.deepEqual(running.data, {});

const stream = parseMiLine('~"hello \\"world\\"\\n"');
assert.equal(stream.type, 'stream');
assert.equal(stream.stream, 'console');
assert.equal(stream.text, 'hello "world"\n');
assert.equal(parseMiLine('&"warning\\n"').stream, 'log');
assert.equal(parseMiLine('@"target\\n"').stream, 'target');

const prompt = parseMiLine('(gdb) \r');
assert.equal(prompt.type, 'prompt');
assert.equal(parseMiLine('not an MI record').type, 'unknown');
assert.equal(parseMiLine(''), null);

// Incremental parsing, including records split across chunks and a final
// prompt that has no trailing newline.
const records = [];
const parser = new MiParser((record) => records.push(record));
parser.feed('=thread-created,id="1"\n~"first');
parser.feed(' line\\n"\n(gdb) ');
assert.equal(records.length, 3);
assert.equal(records[0].type, 'async');
assert.equal(records[0].class, 'thread-created');
assert.equal(records[1].text, 'first line\n');
assert.equal(records[2].type, 'prompt');

// ---------------------------------------------------------------------------
// Session

assert.equal(
  miQuote('a"b\\c\n'),
  '"a\\"b\\\\c\\n"',
);
assert.equal(
  miConsoleCommand('info functions'),
  '-interpreter-exec console "info functions"',
);
assert.equal(
  miCompleteCommand('print add_n'),
  '-complete "print add_n"',
);

const sent = [];
const asyncRecords = [];
const session = new MiSession({
  sendText: (text) => sent.push(text),
  onAsync: (record) => asyncRecords.push(record),
});
session.feed('(gdb) ');
await session.waitReady();
assert.equal(session.ready, true);

const first = session.command('-data-list-register-names');
const second = session.command('-complete "print add_n"');
assert.equal(sent.length, 1);
assert.equal(sent[0], '1-data-list-register-names\n');
session.feed('1^done,register-names=["zero","ra"]\n(gdb) ');
const firstResult = await first;
assert.deepEqual(firstResult.data['register-names'], ['zero', 'ra']);
assert.equal(sent.length, 2);
assert.equal(sent[1], '2-complete "print add_n"\n');
session.feed(
  '2^done,matches=["print add_numbers"],max_completions_reached="0"\n(gdb) ',
);
const secondResult = await second;
assert.deepEqual(secondResult.data.matches, ['print add_numbers']);

const failing = session.command('-bad-command');
session.feed('3^error,msg="Undefined command: \\"bad-command\\""\n(gdb) ');
await assert.rejects(failing, /Undefined command/);

const continuing = session.command('-exec-continue');
session.feed('4^running\n(gdb) ');
await continuing;
assert.equal(session.running, true);
const queued = session.command('-data-list-register-values x');
assert.equal(sent.length, 4);
assert.equal(sent[3], '4-exec-continue\n');
session.feed(
  '*stopped,reason="end-stepping-range",frame={addr="0x10000068"}\n(gdb) ',
);
assert.equal(asyncRecords.length, 1);
assert.equal(asyncRecords[0].class, 'stopped');
assert.equal(sent.length, 5);
assert.equal(sent[4], '5-data-list-register-values x\n');
session.feed('5^done,register-values=[{number="32",value="0x10000068"}]\n(gdb) ');
const queueResult = await queued;
assert.equal(queueResult.data['register-values'][0].value, '0x10000068');
assert.equal(session.running, false);

session.close(new Error('test finished'));
assert.equal(session.closed, true);
await assert.rejects(session.command('-anything'), /closed/);

// A result record with class "exit" (from -gdb-exit) closes the session and
// fails commands that are still queued.
let exitCallback = false;
const exitSession = new MiSession({
  sendText: () => {},
  onExit: () => {
    exitCallback = true;
  },
});
exitSession.feed('(gdb) ');
await exitSession.waitReady();
const quitting = exitSession.command('-gdb-exit');
const queuedAfterExit = exitSession.command('-data-list-register-names');
exitSession.feed('1^exit\n');
await quitting;
assert.equal(exitSession.closed, true);
assert.equal(exitCallback, true);
await assert.rejects(queuedAfterExit, /GDB exited/);

console.log('PASS MI parser/session test');
