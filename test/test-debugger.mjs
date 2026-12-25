// Real-browser test for the MI3 debugger UI:
//   * verify GDB auto-starts once and file loading uses MI3 without restarts
//   * load a coredump before the ELF, then the ELF (auto attach /dev/coredump)
//   * verify the page contains only the GDB console (no debugger side panels)
//   * verify MI3 completion, GDB script sourcing and the persistent GDB session
//   * load a built-in script and a dropped user script from the script library
//   * verify coredump clear/rebind and explicit restart behavior
//
// Run: node test/test-debugger.mjs

import { spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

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
        (server) => new Promise((resolveClose) => server.close(resolveClose)),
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

const [httpPort, resultPort] = await freePorts(2);

let resolveResult;
const resultPromise = new Promise((resolvePromise) => {
  resolveResult = resolvePromise;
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
    if (request.url === '/result') {
      try {
        resolveResult(JSON.parse(body));
      } catch (error) {
        resolveResult({ ok: false, details: { stage: 'result-parse', error: String(error) } });
      }
    }
  });
});
await new Promise((resolveListen) =>
  resultServer.listen(resultPort, '127.0.0.1', resolveListen),
);

const server = spawn(process.execPath, [resolve(root, 'server/server.mjs')], {
  env: {
    ...process.env,
    HTTP_PORT: String(httpPort),
    HOST: '127.0.0.1',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (data) => (serverLog += data));
server.stderr.on('data', (data) => (serverLog += data));

const profile = await mkdtemp(join(tmpdir(), 'webgdb-firefox-debugger-'));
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

const browserUrl = `http://127.0.0.1:${httpPort}/test/debugger-test.html?result=${encodeURIComponent(
  `http://127.0.0.1:${resultPort}/result`,
)}`;

const firefoxBinary = process.env.FIREFOX || 'firefox';
const firefox = spawn(
  firefoxBinary,
  ['--headless', '--no-remote', '--profile', profile, browserUrl],
  { env: { ...process.env, MOZ_HEADLESS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] },
);
let firefoxLog = '';
firefox.stdout.on('data', (data) => (firefoxLog += data));
firefox.stderr.on('data', (data) => (firefoxLog += data));

let result;
try {
  await waitFor(async () => {
    try {
      return (await fetch(`http://127.0.0.1:${httpPort}/healthz`)).ok;
    } catch {
      return false;
    }
  }, 'web server');

  result = await Promise.race([
    resultPromise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('debugger browser test timed out')), 240_000),
    ),
  ]);
} catch (error) {
  console.error('--- firefox ---');
  console.error(firefoxLog);
  console.error('--- server ---');
  console.error(serverLog);
  throw error;
} finally {
  for (const child of [firefox, server]) {
    if (child.pid && !child.killed) {
      child.kill('SIGKILL');
    }
  }
  resultServer.close();
}

if (!result?.ok) {
  console.error('--- browser result ---');
  console.error(JSON.stringify(result, null, 2));
  console.error('--- firefox ---');
  console.error(firefoxLog);
  console.error('--- server ---');
  console.error(serverLog);
  process.exit(1);
}

console.log('PASS debugger UI test (MI3 UI + coredump + completion + scripts)');
console.log(JSON.stringify(result.details));
process.exit(0);
