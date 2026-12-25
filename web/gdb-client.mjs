// SPDX-License-Identifier: BSD-3-Clause
//
// Host-side adapter for the Emscripten build of GDB.
//
// GDB reads commands from stdin, writes console output to stdout and stderr,
// and talks to the target over a serial character device.  Inside the browser
// these endpoints are Emscripten MemFS character devices backed by JavaScript
// queues.  read() returns EAGAIN while a queue is empty; poll() reports POLLIN
// as soon as data arrives.  Emscripten's JSPI-aware poll() lets GDB wait on a
// JavaScript promise without worker threads or Asyncify.

const POLLIN = 1;
const POLLOUT = 4;
const EAGAIN = 6;

/** True when the host provides WebAssembly JavaScript Promise Integration. */
export function hasJspi() {
  const api = globalThis.WebAssembly;
  return (
    typeof api?.Suspending === 'function' &&
    typeof api?.promising === 'function'
  );
}

/**
 * Start one GDB instance.
 *
 * @param {object} options
 * @param {Function} options.createGdb  Module factory exported by dist/gdb.js
 * @param {Uint8Array} options.wasm     Contents of dist/gdb.wasm
 * @param {Object<string, Uint8Array>} [options.files]  Initial files in MemFS
 * @param {string[]} [options.args]     Arguments for GDB (without argv[0])
 * @param {(bytes: Uint8Array) => void} [options.onCoredump]  Serial output from /dev/coredump
 * @param {(text: string) => void} [options.onStdout]
 * @param {(text: string) => void} [options.onStderr]
 * @returns {Promise<{stdin: Function, coredumpRemote: Function, writeFile: Function, exited: Promise<any>}>}
 */
export async function startGdb({
  createGdb,
  wasm,
  files = {},
  args = [],
  onCoredump = () => {},
  onStdout = () => {},
  onStderr = () => {},
} = {}) {
  if (!hasJspi()) {
    throw new Error(
      'GDB needs WebAssembly JSPI (WebAssembly.Suspending and WebAssembly.promising).',
    );
  }
  if (typeof createGdb !== 'function' || !wasm) {
    throw new TypeError('startGdb() needs createGdb and the bytes of dist/gdb.wasm');
  }

  const instance = await loadModule(createGdb, wasm, onStdout, onStderr);
  const fs = instance.FS;
  if (!fs?.registerDevice) {
    throw new Error('This GDB build has no Emscripten filesystem support.');
  }

  for (const [path, contents] of Object.entries(files)) {
    writeFsFile(fs, path, contents);
  }

  const input = createByteDevice(fs, '/dev/gdb-stdin', 90);
  createTextDevice(fs, '/dev/gdb-stdout', 91, onStdout);
  createTextDevice(fs, '/dev/gdb-stderr', 92, onStderr);
  const coredump = createByteDevice(fs, '/dev/coredump', 93, {
    serial: true,
    onWrite: onCoredump,
  });

  bindDescriptor(fs, 0, '/dev/gdb-stdin', 0);
  bindDescriptor(fs, 1, '/dev/gdb-stdout', 1);
  bindDescriptor(fs, 2, '/dev/gdb-stderr', 1);

  // A copy is required because callMain() prepends the program name.
  const exited = Promise.resolve(instance.callMain([...args]));
  const encoder = new TextEncoder();

  return {
    stdin(text) {
      input.enqueue(encoder.encode(text));
    },
    coredumpRemote(bytes) {
      coredump.enqueue(bytes);
    },
    writeFile(path, contents) {
      writeFsFile(fs, path, contents);
    },
    exited,
  };
}

async function loadModule(createGdb, wasm, onStdout, onStderr) {
  // Emscripten does not catch a rejection from instantiateWasm, so race the
  // factory against a promise that our callback can reject.
  let rejectLoad;
  const loadFailure = new Promise((_, reject) => {
    rejectLoad = reject;
  });

  const module = createGdb({
    print(text) {
      onStdout(`${text}\n`);
    },
    printErr(text) {
      onStderr(`${text}\n`);
    },
    instantiateWasm(imports, ready) {
      WebAssembly.instantiate(wasm, imports)
        .then((result) => ready(result.instance ?? result))
        .catch(rejectLoad);
      return {};
    },
  });

  return Promise.race([loadFailure, module]);
}

function parentDir(path) {
  const slash = path.lastIndexOf('/');
  return slash > 0 ? path.slice(0, slash) : '/';
}

function writeFsFile(fs, path, contents) {
  const bytes = contents instanceof Uint8Array ? contents : new Uint8Array(contents);
  fs.mkdirTree(parentDir(path));
  fs.writeFile(path, bytes);
}

function bindDescriptor(fs, fd, path, flags) {
  const previous = fs.getStream(fd);
  if (previous) {
    fs.close(previous);
  }
  const opened = fs.open(path, flags);
  // Emscripten 6 returns a stream; older versions returned the descriptor.
  const assigned = typeof opened === 'number' ? opened : opened.fd;
  if (assigned !== fd) {
    throw new Error(`cannot install ${path} on descriptor ${fd} (got ${assigned})`);
  }
}

class ByteQueue {
  constructor() {
    this.chunks = [];
    this.offset = 0;
    this.length = 0;
  }

  push(bytes) {
    if (!bytes?.length) {
      return false;
    }
    this.chunks.push(bytes);
    this.length += bytes.length;
    return true;
  }

  take(buffer, offset, maximum) {
    let written = 0;
    while (written < maximum && this.chunks.length) {
      const chunk = this.chunks[0];
      const available = chunk.length - this.offset;
      const count = Math.min(available, maximum - written);
      buffer.set(
        chunk.subarray(this.offset, this.offset + count),
        offset + written,
      );
      this.offset += count;
      written += count;
      if (this.offset === chunk.length) {
        this.chunks.shift();
        this.offset = 0;
      }
    }
    this.length -= written;
    return written;
  }

  get empty() {
    return this.length === 0;
  }
}

function createByteDevice(fs, path, major, { serial = false, onWrite = () => {} } = {}) {
  const bytes = new ByteQueue();
  const id = fs.makedev(major, 0);

  fs.registerDevice(id, {
    open(stream) {
      // A serial target is put into raw mode by GDB.  Giving the stream a
      // minimal TTY object lets Emscripten accept those ioctls.
      if (serial) {
        stream.tty = { ops: {} };
      }
    },
    close() {},
    read(stream, buffer, offset, length) {
      if (bytes.empty) {
        throw new fs.ErrnoError(EAGAIN);
      }
      return bytes.take(buffer, offset, length);
    },
    write(stream, buffer, offset, length) {
      const chunk = new Uint8Array(
        buffer.buffer,
        buffer.byteOffset + offset,
        length,
      ).slice();
      onWrite(chunk);
      return length;
    },
    poll() {
      return (bytes.empty ? 0 : POLLIN) | POLLOUT;
    },
  });

  fs.mkdev(path, 0o666, id);
  const node = fs.lookupPath(path).node;

  return {
    enqueue(input) {
      const source = input instanceof Uint8Array ? input : new Uint8Array(input ?? []);
      const chunk = source.slice();
      if (bytes.push(chunk)) {
        node.notifyListeners(POLLIN);
      }
    },
  };
}

function createTextDevice(fs, path, major, sink) {
  const decoder = new TextDecoder();
  return createByteDevice(fs, path, major, {
    onWrite(chunk) {
      const text = decoder.decode(chunk, { stream: true });
      if (text) {
        sink(text);
      }
    },
  });
}
