// Browser side of the webgdb MCP <-> GDB/MI3 bridge.
//
// This is the only WebSocket in the application. It carries MCP tool calls and
// browser/coredump state; the browser executes each command through the GDB
// MI3 console interpreter (-interpreter-exec console). It is deliberately not
// a GDB Remote Serial Protocol transport: GDB's target remote only talks to
// the in-page coredump RSP target (the bugkiller-style gdb server).

import { translate } from './i18n.mjs';

export const SESSION_PROTOCOL = 1;

function bridgeErrorMessage(key, params) {
  const language =
    globalThis.document?.documentElement?.dataset.lang === 'zh' ? 'zh' : 'en';
  return translate(language, key, params);
}

/**
 * Return the application base path for a page URL. Pages live at
 * `<base>/web/debugger.html`; the default root deployment has an empty base.
 */
export function appBasePath(pathname = location.pathname) {
  const marker = '/web/';
  const index = pathname.lastIndexOf(marker);
  if (index >= 0) {
    return pathname.slice(0, index);
  }
  if (pathname.endsWith('/')) {
    return pathname.slice(0, -1);
  }
  return '';
}

/** Discover bridge configuration from the current origin, if it is enabled. */
export async function discoverSessionBridge(
  base = location.href,
  basePath = appBasePath(),
) {
  const prefix = String(basePath || '').replace(/\/+$/, '');
  const response = await fetch(`${prefix}/api/session-bridge`, {
    cache: 'no-store',
  });
  if (!response.ok) {
    return null;
  }
  const config = await response.json();
  if (!config?.enabled) {
    return null;
  }
  const websocketText = config.websocketUrl || '/ws/session';
  const appBaseURL = new URL(`${prefix}/`, base);
  let websocketUrl;
  if (/^[a-z][a-z0-9+.-]*:/i.test(websocketText)) {
    websocketUrl = new URL(websocketText);
  } else if (websocketText.startsWith('/')) {
    websocketUrl = new URL(`${prefix}${websocketText}`, base);
  } else {
    websocketUrl = new URL(websocketText, appBaseURL);
  }
  if (websocketUrl.protocol !== 'ws:' && websocketUrl.protocol !== 'wss:') {
    const pageProtocol = new URL(base).protocol;
    websocketUrl.protocol = pageProtocol === 'https:' ? 'wss:' : 'ws:';
  }
  return {
    websocketUrl: websocketUrl.href,
    mcpUrl: typeof config.mcpUrl === 'string' ? config.mcpUrl : '',
    protocol: config.protocol || SESSION_PROTOCOL,
  };
}

export class SessionBridge {
  constructor({
    websocketUrl,
    mcpUrl = '',
    getState,
    execute,
    onStatus = () => {},
    reconnect = true,
  }) {
    this.websocketUrl = websocketUrl;
    this.mcpUrl = mcpUrl;
    this.getState = getState;
    this.execute = execute;
    this.onStatus = onStatus;
    this.shouldReconnect = reconnect;
    this.ws = null;
    this.sessionId = '';
    this.state = 'idle';
    this.lastError = '';
    this.lastSentState = '';
    this.pendingState = null;
    this.stateFlushScheduled = false;
    this.reconnectTimer = null;
    this.reconnectDelay = 1000;
    this.started = false;
    this.stopped = false;
  }

  start() {
    if (this.started && !this.stopped) {
      return;
    }
    this.started = true;
    this.stopped = false;
    this.connect();
  }

  stop() {
    this.stopped = true;
    this.started = false;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.stateFlushScheduled = false;
    const ws = this.ws;
    this.ws = null;
    this.sessionId = '';
    this.lastSentState = '';
    if (ws) {
      try {
        ws.close();
      } catch {
        // The socket may already be closed.
      }
    }
    this.setState('stopped');
  }

  reconnect() {
    this.stopped = false;
    this.started = true;
    this.lastError = '';
    this.reconnectDelay = 1000;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.stateFlushScheduled = false;
    const previous = this.ws;
    this.ws = null;
    this.sessionId = '';
    this.lastSentState = '';
    if (previous) {
      try {
        previous.close();
      } catch {
        // The socket may already be closed.
      }
    }
    this.connect();
  }

  info() {
    return {
      enabled: true,
      state: this.state,
      sessionId: this.sessionId,
      mcpUrl: this.mcpUrl,
      lastError: this.lastError,
    };
  }

  setState(state) {
    if (this.state === state) {
      this.onStatus(this.info());
      return;
    }
    this.state = state;
    this.onStatus(this.info());
  }

  connect() {
    if (this.stopped) {
      return;
    }
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.sessionId = '';
    this.lastSentState = '';
    this.pendingState = null;
    this.setState('connecting');
    let ws;
    try {
      ws = new WebSocket(this.websocketUrl);
    } catch (error) {
      this.lastError =
        error?.message || bridgeErrorMessage('error.websocketInvalidUrl');
      this.setState('disconnected');
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.setState('handshake');
    };
    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      this.handleMessage(event.data);
    };
    ws.onerror = () => {
      if (this.ws !== ws) return;
      this.lastError = bridgeErrorMessage('error.websocketConnectFailed');
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.sessionId = '';
      this.lastSentState = '';
      this.pendingState = null;
      this.stateFlushScheduled = false;
      this.setState('disconnected');
      this.scheduleReconnect();
    };
  }

  scheduleReconnect() {
    if (this.stopped || !this.shouldReconnect) {
      return;
    }
    clearTimeout(this.reconnectTimer);
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 10_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  handleMessage(data) {
    let message;
    try {
      message = JSON.parse(String(data));
    } catch {
      this.lastError = bridgeErrorMessage('error.websocketInvalidMessage');
      return;
    }
    if (message.type === 'welcome') {
      if (message.protocol !== SESSION_PROTOCOL) {
        this.lastError = bridgeErrorMessage(
          'error.websocketProtocolMismatch',
          { server: message.protocol, page: SESSION_PROTOCOL },
        );
        this.stopped = true;
        const ws = this.ws;
        this.ws = null;
        try {
          ws?.close();
        } catch {
          // The socket may already be closed.
        }
        this.setState('error');
        return;
      }
      this.sessionId = String(message.sessionId || '');
      this.lastError = '';
      this.reconnectDelay = 1000;
      const state = this.getState();
      this.pendingState = null;
      this.lastSentState = JSON.stringify(state);
      this.send({
        type: 'hello',
        protocol: SESSION_PROTOCOL,
        client: { name: 'webgdb-browser', version: '0.1.0' },
        state,
      });
      this.setState('open');
      return;
    }
    if (message.type === 'request') {
      this.handleRequest(message).catch(() => {});
    }
  }

  async handleRequest(message) {
    const id = typeof message.id === 'string' ? message.id : '';
    if (!id) {
      return;
    }
    if (message.method !== 'gdb.command') {
      this.send({
        type: 'response',
        id,
        ok: false,
        error: { message: `unsupported method: ${message.method}` },
      });
      return;
    }
    const command =
      message.params && typeof message.params.command === 'string'
        ? message.params.command
        : '';
    const timeoutSeconds =
      message.params && Number.isFinite(Number(message.params.timeoutSeconds))
        ? Number(message.params.timeoutSeconds)
        : 0;
    try {
      const output = await this.execute(command, timeoutSeconds);
      this.send({
        type: 'response',
        id,
        ok: true,
        result: {
          output: typeof output === 'string' ? output : String(output ?? ''),
          state: this.getState(),
        },
      });
    } catch (error) {
      this.send({
        type: 'response',
        id,
        ok: false,
        error: { message: error?.message || String(error) },
      });
    }
  }

  send(message) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      this.ws.send(JSON.stringify(message));
      return true;
    } catch (error) {
      this.lastError =
        error?.message || bridgeErrorMessage('error.websocketSendFailed');
      return false;
    }
  }

  pushState(state) {
    this.pendingState = state;
    if (this.state !== 'open' || !this.ws || this.stateFlushScheduled) {
      return;
    }
    this.stateFlushScheduled = true;
    queueMicrotask(() => {
      this.stateFlushScheduled = false;
      this.flushState();
    });
  }

  flushState() {
    if (this.state !== 'open' || !this.ws) {
      return;
    }
    const state = this.pendingState ?? this.getState();
    this.pendingState = null;
    let encoded;
    try {
      encoded = JSON.stringify(state);
    } catch {
      return;
    }
    if (encoded === this.lastSentState) {
      return;
    }
    if (this.send({ type: 'state', state })) {
      this.lastSentState = encoded;
    }
  }
}
