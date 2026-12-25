// Real-browser MCP end-to-end test:
//   * start the Go server (HTTPS MCP + HTTP browser UI)
//   * load the real debugger page in Firefox, verify no session exists before
//     opt-in, then click "允许 Agent 连接" to create the UUID/WebSocket bridge
//   * load the ELF and coredump fixtures in that page
//   * drive the browser GDB through HTTPS MCP using the UUID as session_id
//
// Run: node test/test-mcp-bridge.mjs

import { spawn, execFile } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import https from 'node:https';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const basePath = '/tools/gdb';

async function freePorts(count) {
  const servers = [];
  try {
    for (let i = 0; i < count; i += 1) {
      const server = createNetServer();
      servers.push(server);
      await new Promise((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(0, '127.0.0.1', resolveListen);
      });
    }
    const ports = servers.map((server) => server.address().port);
    await Promise.all(
      servers.map(
        (server) =>
          new Promise((resolveClose) => server.close(resolveClose)),
      ),
    );
    return ports;
  } catch (error) {
    for (const server of servers) {
      try {
        server.close();
      } catch {
        // ignore
      }
    }
    throw error;
  }
}

const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));

async function waitFor(check, label, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await wait(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function httpsRequest(url, { method = 'GET', headers = {}, body, ca } = {}) {
  return new Promise((resolveRequest, rejectRequest) => {
    const request = https.request(
      url,
      {
        method,
        headers,
        ca,
        rejectUnauthorized: true,
      },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () => {
          resolveRequest({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    request.on('error', rejectRequest);
    if (body !== undefined) {
      request.write(body);
    }
    request.end();
  });
}

function parseMcpBody(body, contentType) {
  const messages = [];
  if (contentType.includes('text/event-stream')) {
    for (const block of body.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (!data) continue;
      try {
        messages.push(JSON.parse(data));
      } catch {
        // Ignore keepalive or partial SSE data.
      }
    }
    return messages;
  }
  if (!body.trim()) return messages;
  try {
    const parsed = JSON.parse(body);
    messages.push(...(Array.isArray(parsed) ? parsed : [parsed]));
  } catch {
    // Ignore an empty/non-JSON response body.
  }
  return messages;
}

class McpClient {
  constructor(mcpUrl, ca) {
    this.url = new URL(mcpUrl);
    this.ca = ca;
    this.sessionId = '';
    this.protocolVersion = '';
    this.nextId = 1;
  }

  async post(message) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (this.sessionId) {
      headers['Mcp-Session-Id'] = this.sessionId;
    }
    if (this.protocolVersion) {
      headers['MCP-Protocol-Version'] = this.protocolVersion;
    }
    const response = await httpsRequest(this.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(message),
      ca: this.ca,
    });
    if (response.headers['mcp-session-id']) {
      this.sessionId = response.headers['mcp-session-id'];
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`MCP HTTP ${response.status}: ${response.body}`);
    }
    return response;
  }

  async initialize() {
    const response = await this.post({
      jsonrpc: '2.0',
      id: this.nextId++,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'webgdb-e2e', version: '0.1.0' },
      },
    });
    const messages = parseMcpBody(
      response.body,
      response.headers['content-type'] || '',
    );
    const result = messages.find((message) => message.id !== undefined);
    if (!result) {
      throw new Error(`initialize returned no response: ${response.body}`);
    }
    if (result.error) {
      throw new Error(`initialize failed: ${JSON.stringify(result.error)}`);
    }
    this.protocolVersion =
      result.result?.protocolVersion || this.protocolVersion;
    await this.post({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
  }

  async request(method, params) {
    const id = this.nextId++;
    const response = await this.post({
      jsonrpc: '2.0',
      id,
      method,
      ...(params === undefined ? {} : { params }),
    });
    const messages = parseMcpBody(
      response.body,
      response.headers['content-type'] || '',
    );
    const message = messages.find((entry) => entry.id === id);
    if (!message) {
      throw new Error(
        `no JSON-RPC response for ${method}: ${response.body.slice(0, 500)}`,
      );
    }
    if (message.error) {
      throw new Error(`${method} failed: ${JSON.stringify(message.error)}`);
    }
    return message.result;
  }

  callTool(name, args) {
    return this.request('tools/call', { name, arguments: args ?? {} });
  }
}

function toolText(result) {
  return result?.content?.[0]?.text ?? '';
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

const [httpPort, httpsPort, resultPort] = await freePorts(3);
const workDir = await mkdtemp(join(tmpdir(), 'webgdb-mcp-'));
const tlsDir = join(workDir, 'tls');
let serverBinary = process.env.WEBGDB_SERVER_BIN;
let builtDir = null;
if (!serverBinary) {
  builtDir = await mkdtemp(join(tmpdir(), 'webgdb-mcp-build-'));
  serverBinary = join(
    builtDir,
    process.platform === 'win32' ? 'webgdb-server.exe' : 'webgdb-server',
  );
  await execFileAsync(
    process.env.GO || 'go',
    ['build', '-o', serverBinary, './cmd/webgdb-server'],
    { cwd: join(root, 'server-go'), env: process.env },
  );
}

const events = [];
let resolveReady;
const readyPromise = new Promise((resolveEvent) => {
  resolveReady = resolveEvent;
});
const resultServer = createHttpServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => {
    body += chunk;
  });
  request.on('end', () => {
    response.writeHead(200, {
      'Content-Type': 'text/plain',
      'Access-Control-Allow-Origin': '*',
    });
    response.end('ok');
    if (request.url !== '/event') return;
    try {
      const event = JSON.parse(body);
      events.push(event);
      if (event.stage === 'ready' || event.stage === 'error') {
        resolveReady(event);
      }
    } catch {
      // Ignore malformed test-page events.
    }
  });
});
await new Promise((resolveListen) =>
  resultServer.listen(resultPort, '127.0.0.1', resolveListen),
);

const server = spawn(
  serverBinary,
  [
    '-root',
    root,
    '-http',
    `127.0.0.1:${httpPort}`,
    '-https',
    `127.0.0.1:${httpsPort}`,
    '-base-path',
    basePath,
    '-public-mcp-url',
    `https://127.0.0.1:${httpsPort}${basePath}/mcp`,
    '-tls-dir',
    tlsDir,
    '-log-level',
    'info',
  ],
  { stdio: ['ignore', 'pipe', 'pipe'] },
);
let serverLog = '';
server.stdout.on('data', (data) => (serverLog += data));
server.stderr.on('data', (data) => (serverLog += data));

const profile = await mkdtemp(join(tmpdir(), 'webgdb-mcp-firefox-'));
await writeFile(
  join(profile, 'user.js'),
  [
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("browser.startup.homepage_override.mstone", "ignore");',
    'user_pref("browser.aboutwelcome.enabled", false);',
    'user_pref("datareporting.healthreport.uploadEnabled", false);',
    'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);',
  ].join('\n'),
);

const browserUrl = `http://127.0.0.1:${httpPort}${basePath}/test/mcp-bridge-test.html?result=${encodeURIComponent(
  `http://127.0.0.1:${resultPort}/event`,
)}`;
const firefox = spawn(
  process.env.FIREFOX || 'firefox',
  ['--headless', '--no-remote', '--profile', profile, browserUrl],
  {
    env: { ...process.env, MOZ_HEADLESS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);
let firefoxLog = '';
firefox.stdout.on('data', (data) => (firefoxLog += data));
firefox.stderr.on('data', (data) => (firefoxLog += data));

let failure = null;
try {
  await waitFor(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${httpPort}${basePath}/healthz`);
      return response.ok;
    } catch {
      return false;
    }
  }, 'Go webgdb server');

  const event = await Promise.race([
    readyPromise,
    new Promise((_, reject) =>
      setTimeout(
        () => reject(new Error('browser MCP bridge test timed out')),
        180_000,
      ),
    ),
  ]);
  if (event.stage === 'error') {
    throw new Error(
      `browser page failed at ${event.error?.stage}: ${event.error?.message}\n${event.error?.stack || ''}`,
    );
  }
  console.log(`browser MCP session ${event.sessionId}`);
  assert(
    event.mcpUrl.startsWith(`https://127.0.0.1:${httpsPort}${basePath}/mcp`),
    `unexpected MCP URL ${event.mcpUrl}`,
  );

  const ca = await readFile(join(tlsDir, 'ca.pem'));
  const mcp = new McpClient(event.mcpUrl, ca);
  await mcp.initialize();

  const toolsResult = await mcp.request('tools/list', {});
  const toolNames = new Set((toolsResult.tools || []).map((tool) => tool.name));
  assert(
    !toolNames.has('debugger_list_sessions'),
    'debugger_list_sessions must not be exposed; UUIDs are user-supplied capabilities',
  );
  for (const name of ['debugger_session_info', 'debugger_command']) {
    assert(toolNames.has(name), `missing MCP tool ${name}`);
  }

  const infoResult = await mcp.callTool('debugger_session_info', {
    session_id: event.sessionId,
  });
  assert(!infoResult.isError, `debugger_session_info failed: ${toolText(infoResult)}`);
  const session = JSON.parse(toolText(infoResult));
  assert(session.session_id === event.sessionId, 'session info returned the wrong UUID');
  assert(session.ready === true, 'browser session is not ready');
  assert(session.state?.targetMode === 'coredump', 'browser session is not on coredump target');
  assert(session.state?.program === 'hello.elf', 'browser session did not report hello.elf');
  assert(
    toolText(infoResult).includes('hello-coredump.log'),
    `session info did not include the coredump: ${toolText(infoResult)}`,
  );

  // The coredump parser does not initialize registers from log text (same
  // as bugkiller_dump/bugKiller), so set them explicitly before backtracking.
  for (const command of [
    'set $pc = 0x10000056',
    'set $sp = 0x20000e00',
    'set $ra = 0x100000a6',
    'set $s0 = 0x20000e30',
  ]) {
    const setResult = await mcp.callTool('debugger_command', {
      session_id: event.sessionId,
      command,
    });
    assert(!setResult.isError, `${command} failed: ${toolText(setResult)}`);
  }

  const btResult = await mcp.callTool('debugger_command', {
    session_id: event.sessionId,
    command: 'bt',
  });
  assert(!btResult.isError, `bt failed: ${toolText(btResult)}`);
  assert(
    toolText(btResult).includes('add_numbers'),
    `bt did not find add_numbers: ${toolText(btResult)}`,
  );

  const pcResult = await mcp.callTool('debugger_command', {
    session_id: event.sessionId,
    command: 'info registers pc',
  });
  assert(!pcResult.isError, `info registers pc failed: ${toolText(pcResult)}`);
  assert(
    /10000056/i.test(toolText(pcResult)),
    `unexpected pc output: ${toolText(pcResult)}`,
  );

  const missingResult = await mcp.callTool('debugger_command', {
    session_id: '00000000-0000-0000-0000-000000000000',
    command: 'bt',
  });
  assert(
    missingResult.isError &&
      toolText(missingResult).includes('no debug session') &&
      !toolText(missingResult).includes(event.sessionId) &&
      !toolText(missingResult).includes('active sessions'),
    `unknown session leaked or misreported state: ${toolText(missingResult)}`,
  );

  console.log('MCP -> browser GDB commands succeeded');
} catch (error) {
  failure = error;
  console.error('--- test error ---');
  console.error(error);
  console.error('--- events ---');
  console.error(events);
  console.error('--- firefox ---');
  console.error(firefoxLog);
  console.error('--- server ---');
  console.error(serverLog);
} finally {
  for (const child of [firefox, server]) {
    if (child.pid && !child.killed) {
      child.kill('SIGKILL');
    }
  }
  resultServer.close();
  const cleanup = [
    rm(workDir, { recursive: true, force: true }),
    rm(profile, { recursive: true, force: true }),
  ];
  if (builtDir) {
    cleanup.push(rm(builtDir, { recursive: true, force: true }));
  }
  await Promise.allSettled(cleanup);
}

if (failure) {
  process.exit(1);
}
