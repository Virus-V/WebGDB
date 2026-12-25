import { MiParser } from './mi-parser.mjs';

/** Quote a string as a GDB/MI c-string argument. */
export function miQuote(text) {
  return `"${String(text)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')}"`;
}

/**
 * Serialized GDB/MI controller.
 *
 * The transport is deliberately tiny: sendText(text) writes raw bytes to GDB's
 * stdin.  The caller feeds GDB stdout to feed().  Commands are numbered with
 * MI tokens and run one at a time; a command resolves after both its result
 * record and the following prompt have been seen.
 */
export class MiSession {
  constructor({
    sendText,
    onStream = () => {},
    onAsync = () => {},
    onUnknown = () => {},
    onStderr = () => {},
    onExit = () => {},
    onPrompt = () => {},
  }) {
    this.sendText = sendText;
    this.onStream = onStream;
    this.onAsync = onAsync;
    this.onUnknown = onUnknown;
    this.onStderr = onStderr;
    this.onExit = onExit;
    this.onPrompt = onPrompt;
    this.parser = new MiParser((record) => this.handleRecord(record));
    this.ready = false;
    this.resolveReady = null;
    this.rejectReady = null;
    this.readyPromise = new Promise((resolveReady, rejectReady) => {
      this.resolveReady = resolveReady;
      this.rejectReady = rejectReady;
    });
    this.queue = [];
    this.current = null;
    this.atPrompt = false;
    this.targetRunning = false;
    this.nextToken = 1;
    this.closed = false;
  }

  feed(text) {
    this.parser.feed(text);
  }

  feedStderr(text) {
    this.onStderr(text);
  }

  waitReady() {
    return this.readyPromise;
  }

  get running() {
    return this.targetRunning;
  }

  command(command, { allowWhileRunning = false, onStream = null } = {}) {
    if (this.closed) {
      return Promise.reject(new Error('GDB session is closed'));
    }
    return new Promise((resolve, reject) => {
      this.queue.push({
        command,
        allowWhileRunning,
        onStream,
        resolve,
        reject,
      });
      this.pump();
    });
  }

  pump() {
    if (
      this.closed ||
      !this.ready ||
      !this.atPrompt ||
      this.current ||
      this.queue.length === 0
    ) {
      return;
    }
    const item = this.queue[0];
    if (this.targetRunning && !item.allowWhileRunning) {
      return;
    }
    this.queue.shift();
    const token = String(this.nextToken);
    this.nextToken += 1;
    this.current = {
      ...item,
      token,
      result: null,
    };
    this.atPrompt = false;
    try {
      this.sendText(`${token}${item.command}\n`);
    } catch (error) {
      this.current = null;
      this.atPrompt = false;
      item.reject(error);
    }
  }

  handleRecord(record) {
    switch (record.type) {
      case 'prompt': {
        this.atPrompt = true;
        if (this.current && this.current.result) {
          this.finishCurrent();
        } else if (!this.current) {
          if (!this.ready) {
            this.ready = true;
            this.resolveReady();
          }
          this.pump();
        }
        this.onPrompt(record);
        break;
      }
      case 'result': {
        if (!this.ready) {
          this.ready = true;
          this.resolveReady();
        }
        if (this.current && record.token === this.current.token) {
          this.current.result = record;
          if (record.class === 'running') {
            this.targetRunning = true;
          }
          if (record.class === 'exit') {
            this.finishCurrent({ exited: true });
          }
        } else {
          this.onUnknown(record);
        }
        break;
      }
      case 'async': {
        if (record.class === 'running') {
          this.targetRunning = true;
        } else if (record.class === 'stopped') {
          this.targetRunning = false;
          // GDB emits a prompt after the asynchronous stop record.
          this.atPrompt = false;
        }
        this.onAsync(record);
        break;
      }
      case 'stream': {
        this.onStream(record);
        this.current?.onStream?.(record);
        break;
      }
      default: {
        this.onUnknown(record);
        break;
      }
    }
  }

  finishCurrent({ exited = false } = {}) {
    if (!this.current) {
      return;
    }
    const { result, resolve, reject } = this.current;
    this.current = null;
    if (exited) {
      this.atPrompt = false;
      this.closed = true;
      for (const item of this.queue) {
        item.reject(new Error('GDB exited'));
      }
      this.queue = [];
      resolve(result);
      this.onExit();
      return;
    }
    if (result.class === 'error') {
      const error = new Error(result.data?.msg || 'GDB/MI command failed');
      error.miResult = result;
      reject(error);
    } else {
      resolve(result);
    }
    this.pump();
  }

  close(error = new Error('GDB session is closed')) {
    this.closed = true;
    if (!this.ready) {
      this.rejectReady(error);
    }
    if (this.current) {
      this.current.reject(error);
      this.current = null;
    }
    for (const item of this.queue) {
      item.reject(error);
    }
    this.queue = [];
  }
}

/** Convert a CLI command into an MI interpreter-exec request. */
export function miConsoleCommand(command) {
  return `-interpreter-exec console ${miQuote(command)}`;
}

/** Ask GDB for completions for the given command-line prefix. */
export function miCompleteCommand(prefix) {
  return `-complete ${miQuote(prefix)}`;
}
