// Dedicated worker that hosts GDB.  A worker can be terminated when the page
// loads another program or restarts, which is not otherwise possible with a
// JSPI-suspended GDB instance.
//
// Classic worker (not a module): importScripts() defines the global createGdb
// factory from dist/gdb.js, and the ES module loader supplies startGdb().

importScripts('../dist/gdb.js');

const gdbClient = import('./gdb-client.mjs');

let session = null;
let pendingMessages = [];
let stdoutBuffer = '';
let stderrBuffer = '';
let flushTimer = null;
let exitReported = false;

function scheduleFlush() {
  if (flushTimer === null) {
    flushTimer = setTimeout(flushOutput, 4);
  }
}

function flushOutput() {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (stdoutBuffer) {
    postMessage({ type: 'stdout', text: stdoutBuffer });
    stdoutBuffer = '';
  }
  if (stderrBuffer) {
    postMessage({ type: 'stderr', text: stderrBuffer });
    stderrBuffer = '';
  }
}

async function start(message) {
  try {
    const { startGdb } = await gdbClient;

    const response = await fetch(message.wasmUrl);
    if (!response.ok) {
      throw new Error(
        `could not fetch ${message.wasmUrl}: ${response.status} ${response.statusText}`,
      );
    }
    const wasm = new Uint8Array(await response.arrayBuffer());

    const files = {};
    for (const [path, data] of Object.entries(message.files ?? {})) {
      // The page transfers ArrayBuffers; startGdb() writes Uint8Arrays.
      files[path] = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
    }

    session = await startGdb({
      createGdb: globalThis.createGdb,
      wasm,
      files,
      args: message.args ?? [],
      onStdout(text) {
        stdoutBuffer += text;
        scheduleFlush();
      },
      onStderr(text) {
        stderrBuffer += text;
        scheduleFlush();
      },
      onCoredump(bytes) {
        postMessage({ type: 'coredump', data: bytes }, [bytes.buffer]);
      },
    });

    postMessage({ type: 'ready' });
    for (const queued of pendingMessages) {
      handle(queued);
    }
    pendingMessages = [];

    session.exited.then(
      (code) => {
        if (exitReported) {
          return;
        }
        exitReported = true;
        flushOutput();
        postMessage({ type: 'exited', code });
      },
      (error) => {
        if (exitReported) {
          return;
        }
        exitReported = true;
        flushOutput();
        postMessage({
          type: 'error',
          message: String(error?.stack ?? error),
        });
      },
    );
  } catch (error) {
    flushOutput();
    postMessage({ type: 'error', message: String(error?.stack ?? error) });
  }
}

function handle(message) {
  if (!session) {
    pendingMessages.push(message);
    return;
  }
  switch (message.type) {
    case 'stdin':
      session.stdin(message.text);
      break;
    case 'coredumpRemote':
      session.coredumpRemote(
        message.data instanceof Uint8Array
          ? message.data
          : new Uint8Array(message.data),
      );
      break;
    case 'file':
      try {
        session.writeFile(
          message.path,
          message.data instanceof Uint8Array
            ? message.data
            : new Uint8Array(message.data),
        );
        postMessage({ type: 'file-written', id: message.id });
      } catch (error) {
        postMessage({
          type: 'file-error',
          id: message.id,
          message: String(error?.message ?? error),
        });
      }
      break;
    default:
      postMessage({
        type: 'error',
        message: `unknown worker message: ${message.type}`,
      });
  }
}

self.onmessage = (event) => {
  const message = event.data;
  if (message.type === 'start') {
    start(message);
    return;
  }
  handle(message);
};
