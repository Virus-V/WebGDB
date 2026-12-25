#!/usr/bin/env node
// Drive the WebGDB page in headless Firefox through Marionette.
//
// The script uploads an ELF and a coredump log, clicks "允许 Agent 连接",
// prints the resulting MCP session as JSON, and then keeps the browser open so
// an agent can use the session through the WebGDB MCP tools. Stop it with
// SIGINT/SIGTERM to close the browser and destroy the session.
//
// Usage:
//   node tools/webgdb-browser.mjs --elf firmware.elf --log coredump.log
//   node tools/webgdb-browser.mjs --url http://127.0.0.1:8081/ --elf ...
//
// Requires Firefox with Marionette support (Firefox ESR 153 is tested) and
// Node.js 26. No npm dependencies are used.

import { spawn } from 'node:child_process';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

const DEFAULT_URL = 'https://open.bouffalolab.com/tools/gdb/web/debugger.html';

function parseArgs(argv) {
  const options = {
    url: DEFAULT_URL,
    elf: '',
    log: '',
    port: 0,
    timeout: 180_000,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      throw new Error(`unexpected argument: ${arg}`);
    }
    const name = arg.slice(2);
    if (!['url', 'elf', 'log', 'port', 'timeout'].includes(name)) {
      throw new Error(`unknown option: ${arg}`);
    }
    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`missing value for ${arg}`);
    }
    index += 1;
    if (name === 'port' || name === 'timeout') {
      const number = Number(value);
      if (!Number.isFinite(number) || number < 0) {
        throw new Error(`invalid ${arg}: ${value}`);
      }
      options[name] = number;
    } else {
      options[name] = value;
    }
  }
  options.elf = resolve(options.elf || 'test/fixtures/hello.elf');
  options.log = resolve(options.log || 'test/fixtures/hello-coredump.log');
  return options;
}

function usage() {
  return `Usage: node tools/webgdb-browser.mjs [options]

Options:
  --url URL       WebGDB debugger URL
                  (default ${DEFAULT_URL})
  --elf FILE      ELF file to upload (default test/fixtures/hello.elf)
  --log FILE      coredump log to upload
                  (default test/fixtures/hello-coredump.log)
  --port N        Marionette port; 0 picks a free port (default 0)
  --timeout MS    upload/connect timeout (default 180000)
  --help          show this help

Prints one line beginning with WEBGDB_SESSION followed by a JSON object that
contains the MCP session id and the page state. Keep the process alive while
the agent uses that session; Ctrl-C closes the browser and ends the session.`;
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const { port } = server.address();
  await new Promise((resolveClose) => server.close(resolveClose));
  return port;
}

class Marionette {
  constructor(port) {
    this.port = port;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.nextId = 1;
    this.pending = new Map();
    this.helloReady = new Promise((resolveReady) => {
      this.resolveHello = resolveReady;
    });
  }

  async connect() {
    for (let attempt = 0; attempt < 160; attempt += 1) {
      try {
        this.socket = await new Promise((resolveConnect, rejectConnect) => {
          const socket = net.connect(this.port, '127.0.0.1');
          socket.once('connect', () => resolveConnect(socket));
          socket.once('error', rejectConnect);
        });
        break;
      } catch {
        await sleep(250);
      }
    }
    if (!this.socket) {
      throw new Error('could not connect to Firefox Marionette');
    }
    this.socket.on('data', (chunk) => this.onData(chunk));
    this.socket.on('error', (error) => this.failAll(error));
    this.socket.on('close', () => this.failAll(new Error('Marionette connection closed')));
    await this.helloReady;
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (true) {
      const colon = this.buffer.indexOf(0x3a);
      if (colon < 0) return;
      const length = Number(this.buffer.subarray(0, colon).toString());
      if (!Number.isFinite(length)) {
        this.failAll(new Error('invalid Marionette message length'));
        return;
      }
      const start = colon + 1;
      if (this.buffer.length < start + length) return;
      const message = JSON.parse(
        this.buffer.subarray(start, start + length).toString(),
      );
      this.buffer = this.buffer.subarray(start + length);
      if (!Array.isArray(message)) {
        // The server starts with a protocol hello object.
        this.resolveHello();
        continue;
      }
      const [, id, error, result] = message;
      const request = this.pending.get(id);
      if (!request) continue;
      this.pending.delete(id);
      if (error) {
        request.reject(new Error(JSON.stringify(error)));
      } else {
        request.resolve(result);
      }
    }
  }

  failAll(error) {
    for (const request of this.pending.values()) {
      request.reject(error);
    }
    this.pending.clear();
  }

  command(name, params = {}) {
    if (!this.socket) {
      return Promise.reject(new Error('Marionette is not connected'));
    }
    const id = this.nextId;
    this.nextId += 1;
    const payload = Buffer.from(JSON.stringify([0, id, name, params]));
    this.socket.write(
      Buffer.concat([Buffer.from(`${payload.length}:`), payload]),
    );
    return new Promise((resolveRequest, rejectRequest) => {
      this.pending.set(id, { resolve: resolveRequest, reject: rejectRequest });
    });
  }

  async execute(script, args = []) {
    const result = await this.command('WebDriver:ExecuteScript', {
      script,
      args,
    });
    return result?.value;
  }

  async waitFor(script, label, timeoutMs, args = []) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
      try {
        last = await this.execute(script, args);
        if (last) return last;
      } catch (error) {
        last = `error: ${error.message}`;
      }
      await sleep(250);
    }
    throw new Error(
      `timed out waiting for ${label} (last=${JSON.stringify(last)})`,
    );
  }

  async findByCss(selector) {
    const result = await this.command('WebDriver:FindElement', {
      using: 'css selector',
      value: selector,
    });
    const id =
      result?.value?.['element-6066-11e4-a52e-4f735466cecf'];
    if (!id) throw new Error(`element not found: ${selector}`);
    return id;
  }

  async upload(selector, path) {
    const id = await this.findByCss(selector);
    await this.command('WebDriver:ElementSendKeys', { id, text: path });
  }

  close() {
    if (this.socket) {
      this.socket.end();
      this.socket = null;
    }
  }
}

function describeError(error) {
  return error?.stack || error?.message || String(error);
}

const options = parseArgs(process.argv.slice(2));
if (options.help) {
  console.log(usage());
  process.exit(0);
}

let firefox;
let client;
let profile;
let closing = false;
let firefoxLog = '';

async function readPageDiagnostics() {
  if (!client) return {};
  try {
    return {
      webgdb: await client.execute(
        'return window.webgdb ? { state: window.webgdb.state, mcp: window.webgdb.mcp } : null;',
      ),
      console: await client.execute(
        'return typeof window.webgdb?.consoleText === "function" ? window.webgdb.consoleText() : "";',
      ),
    };
  } catch {
    return {};
  }
}

async function shutdown(exitCode = 0) {
  if (closing) return;
  closing = true;
  try {
    await client?.command('WebDriver:DeleteSession');
  } catch {
    // The browser may already be gone.
  }
  client?.close();
  if (firefox && firefox.exitCode === null) {
    firefox.kill('SIGTERM');
    await Promise.race([
      new Promise((resolveExit) => firefox.once('exit', resolveExit)),
      sleep(2000),
    ]);
    if (firefox.exitCode === null) {
      firefox.kill('SIGKILL');
    }
  }
  if (profile) {
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
  process.exit(exitCode);
}

try {
  for (const file of [options.elf, options.log]) {
    const info = await stat(file);
    if (!info.isFile()) {
      throw new Error(`not a regular file: ${file}`);
    }
  }
  const port = options.port || (await freePort());
  profile = await mkdtemp(join(tmpdir(), 'webgdb-browser-'));
  await writeFile(
    join(profile, 'user.js'),
    [
      `user_pref("marionette.port", ${port});`,
      'user_pref("browser.shell.checkDefaultBrowser", false);',
      'user_pref("browser.startup.homepage_override.mstone", "ignore");',
      'user_pref("browser.aboutwelcome.enabled", false);',
      'user_pref("datareporting.healthreport.uploadEnabled", false);',
      'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);',
    ].join('\n'),
  );

  const firefoxBinary = process.env.FIREFOX || 'firefox-esr';
  firefox = spawn(
    firefoxBinary,
    ['--headless', '--no-remote', '--marionette', '--profile', profile],
    {
      env: { ...process.env, MOZ_HEADLESS: '1' },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  firefox.stderr.on('data', (chunk) => {
    firefoxLog = (firefoxLog + chunk.toString()).slice(-8000);
  });
  firefox.once('error', (error) => {
    firefoxLog += `\nspawn error: ${error.message}`;
  });

  client = new Marionette(port);
  await client.connect();
  await client.command('WebDriver:NewSession', { capabilities: {} });
  await client.command('WebDriver:Navigate', { url: options.url });

  console.log(`opened ${options.url}`);
  await client.waitFor(
    'return !!(window.webgdb && window.webgdb.state && window.webgdb.state.gdbReady);',
    'GDB startup',
    options.timeout,
  );
  console.log('GDB ready');

  await client.upload('#program-input', options.elf);
  await client.waitFor(
    'const state = window.webgdb?.state; return !!(state && state.programLoaded && state.program);',
    `ELF upload (${basename(options.elf)})`,
    options.timeout,
  );
  console.log(`ELF loaded: ${basename(options.elf)}`);

  await client.upload('#coredump-input', options.log);
  await client.waitFor(
    'const state = window.webgdb?.state; return !!(state && state.coredump && state.targetMode === "coredump" && state.targetAttached);',
    `coredump upload (${basename(options.log)})`,
    options.timeout,
  );
  console.log(`coredump loaded: ${basename(options.log)}`);

  await client.waitFor(
    'return !document.querySelector("#mcp-connect")?.hidden;',
    'MCP connect button',
    options.timeout,
  );
  await client.execute(
    'document.querySelector("#mcp-connect").click(); return true;',
  );
  const bridge = await client.waitFor(
    'const mcp = window.webgdb?.mcp; return mcp && mcp.state === "open" && mcp.sessionId ? { ...mcp } : null;',
    'MCP session',
    options.timeout,
  );
  const state = await client.execute('return window.webgdb.state;');
  console.log(
    `WEBGDB_SESSION ${JSON.stringify({
      sessionId: bridge.sessionId,
      mcpUrl: bridge.mcpUrl,
      state,
    })}`,
  );
  console.log('Browser is being kept open for MCP; press Ctrl-C to close it.');

  // The process intentionally stays alive until it is signalled. Closing the
  // page also destroys the MCP debug session.
  await new Promise((resolveHold) => {
    process.once('SIGINT', resolveHold);
    process.once('SIGTERM', resolveHold);
  });
  await shutdown(0);
} catch (error) {
  console.error(`webgdb-browser: ${describeError(error)}`);
  const diagnostics = await readPageDiagnostics();
  if (diagnostics.webgdb || diagnostics.console) {
    console.error(
      `page diagnostics: ${JSON.stringify({
        webgdb: diagnostics.webgdb,
        console: String(diagnostics.console || '').slice(-2000),
      })}`,
    );
  }
  if (firefoxLog) {
    console.error('firefox log:');
    console.error(firefoxLog);
  }
  await shutdown(1);
}
