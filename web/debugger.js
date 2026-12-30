import {
  MiSession,
  miCompleteCommand,
  miConsoleCommand,
  miQuote,
} from './mi-session.mjs';
import { discoverSessionBridge, SessionBridge } from './session-bridge.mjs';
import {
  applyTranslations,
  detectLanguage,
  saveLanguage,
  translate,
} from './i18n.mjs';

const $ = (id) => document.getElementById(id);
const wasmUrl = new URL('../dist/gdb.wasm', location.href).href;
const SCRIPT_PATH = '/scripts/user.gdb';
const SCRIPT_STORAGE_KEY = 'webgdb.script.v1';
const SCRIPT_LIBRARY_KEY = 'webgdb.scriptLibrary.v1';
const SCRIPT_MANIFEST_URL = new URL('./scripts/manifest.json', location.href).href;

function element(tag, className = '', text = undefined) {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

function safeBaseName(name) {
  const base = String(name).split(/[\\/]/).pop() || '';
  const clean = base.replace(/[\x00-\x1f]/g, '_');
  if (!clean || clean === '.' || clean === '..') {
    return 'program.elf';
  }
  return clean;
}

function safeScriptName(name) {
  const base = String(name).split(/[\\/]/).pop() || '';
  const clean = base.replace(/[\x00-\x1f]/g, '_');
  if (!clean || clean === '.' || clean === '..') {
    return 'script.gdb';
  }
  return clean;
}

function longestCommonPrefix(values) {
  if (!values.length) {
    return '';
  }
  let prefix = values[0];
  for (let i = 1; i < values.length; i += 1) {
    const value = values[i];
    const limit = Math.min(prefix.length, value.length);
    let j = 0;
    while (j < limit && prefix[j] === value[j]) {
      j += 1;
    }
    prefix = prefix.slice(0, j);
    if (!prefix) {
      break;
    }
  }
  return prefix;
}

function formatByteSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

let coredumpModulesPromise = null;
function loadCoredumpModules() {
  if (!coredumpModulesPromise) {
    coredumpModulesPromise = Promise.all([
      import('./coredump.mjs'),
      import('./coredump-target.mjs'),
    ]).then(([parser, target]) => ({
      parseBflbCoredumpLog: parser.parseBflbCoredumpLog,
      selectBflbCoredumpBlock: parser.selectBflbCoredumpBlock,
      CoredumpRspServer: target.CoredumpRspServer,
    }));
  }
  return coredumpModulesPromise;
}

class DebuggerApp {
  constructor() {
    this.language = detectLanguage();
    this.worker = null;
    this.session = null;
    this.generation = 0;

    this.program = null;
    this.programLoaded = null;
    this.coredump = null;
    this.coredumpBlockOptionsFor = null;
    this.script = null;
    this.builtinScripts = [];
    this.userScripts = [];
    this.scriptManifestLoaded = false;
    this.attachedCoredump = null;
    this.attachedProgram = null;
    this.sourcedScript = null;
    this.coredumpModules = null;
    this.coredumpServer = null;

    this.starting = false;
    this.exited = false;
    this.gdbFailed = false;
    this.running = false;
    this.targetMode = 'none';
    this.targetAttached = false;
    this.targetOperationInProgress = false;

    this.consolePendingCount = 0;
    this.restoreConsoleFocus = false;
    this.setupQueue = Promise.resolve();
    this.setupPending = 0;
    this.fileRequests = new Map();
    this.fileRequestId = 0;
    this.startPromise = null;

    this.history = [];
    this.historyIndex = 0;
    this.savedInput = '';
    this.completionContext = null;
    this.completionRequestId = 0;

    this.bridge = null;
    this.bridgeConfig = null;
    this.startingBridge = false;
    this.bridgeInfo = {
      enabled: false,
      state: 'disabled',
      sessionId: '',
      mcpUrl: '',
      lastError: '',
    };

    this.term = null;
    this.fitAddon = null;
    this.toastTimer = null;
    this.consoleFit = () => {};

    this.applyLanguage();
    this.restoreScriptLibrary();
    this.initTerminal();
    this.bindEvents();
    this.updateAll();
    this.loadScriptManifest();
    this.startGdb()
      .then((started) => {
        if (started && (this.program || this.coredump || this.script)) {
          return this.requestGdbSync();
        }
        return undefined;
      })
      .catch((error) => this.handleUiError(error));
  }

  // -------------------------------------------------------------------------
  // Language

  t(key, params = {}) {
    return translate(this.language, key, params);
  }

  applyLanguage() {
    const language = this.language;
    document.documentElement.lang = language === 'zh' ? 'zh-CN' : 'en';
    document.documentElement.dataset.lang = language;
    document.title = this.t('app.title');
    applyTranslations(document, language);
    const toggle = $('language-toggle');
    if (toggle) {
      toggle.textContent = language === 'zh' ? 'English' : '中文';
      toggle.lang = language === 'zh' ? 'en' : 'zh-CN';
    }
    document.documentElement.classList.remove('i18n-loading');
  }

  setLanguage(language) {
    const next = language === 'zh' ? 'zh' : 'en';
    if (next === this.language) {
      return;
    }
    this.language = next;
    saveLanguage(next);
    this.applyLanguage();
    this.updateAll();
    this.renderScriptManager();
  }

  // -------------------------------------------------------------------------
  // Terminal

  initTerminal() {
    const term = new Terminal({
      convertEol: true,
      cursorBlink: false,
      disableStdin: true,
      scrollback: 5000,
      fontSize: 12,
      fontFamily:
        'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
      theme: {
        background: '#ffffff',
        foreground: '#1f2937',
        cursor: '#ffffff',
        selectionBackground: '#c7e8e3',
        black: '#1f2937',
        red: '#b91c1c',
        green: '#15803d',
        yellow: '#a16207',
        blue: '#1d4ed8',
        magenta: '#7e22ce',
        cyan: '#0e7490',
        white: '#64748b',
        brightBlack: '#6b7280',
        brightRed: '#dc2626',
        brightGreen: '#16a34a',
        brightYellow: '#ca8a04',
        brightBlue: '#2563eb',
        brightMagenta: '#9333ea',
        brightCyan: '#0891b2',
        brightWhite: '#94a3b8',
      },
    });
    term.open($('console-output'));
    this.term = term;

    if (globalThis.FitAddon?.FitAddon) {
      this.fitAddon = new FitAddon.FitAddon();
      term.loadAddon(this.fitAddon);
      this.consoleFit = () => {
        try {
          this.fitAddon.fit();
        } catch {
          // The console may not have a laid-out size during startup.
        }
      };
      const observer = new ResizeObserver(() => this.consoleFit());
      observer.observe($('console-output'));
      window.addEventListener('resize', () => this.consoleFit());
      requestAnimationFrame(() => this.consoleFit());
    }
  }

  clearConsole() {
    this.term.reset();
    this.hideCompletion();
  }

  writeConsoleRaw(text) {
    if (this.term) {
      this.term.write(text);
    }
  }

  writeConsoleError(text) {
    this.writeConsoleRaw(`\r\n\x1b[31m${text}\x1b[0m\r\n`);
  }

  writeConsoleSystem(text) {
    this.writeConsoleRaw(`\x1b[90m${text}\x1b[0m\r\n`);
  }

  writeConsoleCommand(command, label = 'gdb') {
    this.writeConsoleRaw(
      `\x1b[90m(${label})\x1b[0m \x1b[32m${command}\x1b[0m\r\n`,
    );
  }

  consoleText() {
    const buffer = this.term.buffer.active;
    const lines = [];
    for (let i = 0; i < buffer.length; i += 1) {
      lines.push(buffer.getLine(i)?.translateToString(true) ?? '');
    }
    return lines.join('\n');
  }

  focusConsoleInput() {
    const input = $('console-input');
    if (!input || input.disabled || document.activeElement === input) {
      return;
    }
    input.focus({ preventScroll: true });
  }

  collapseConsoleInputSelection() {
    const input = $('console-input');
    if (
      document.activeElement === input &&
      input.selectionStart !== input.selectionEnd
    ) {
      const caret = input.selectionEnd ?? input.value.length;
      input.setSelectionRange(caret, caret);
    }
  }

  // Copy console selection while the command input keeps focus. Without this
  // the browser would copy the (usually empty) selection inside the input.
  handleConsoleCopy(event) {
    const input = $('console-input');
    if (
      document.activeElement !== input ||
      input.selectionStart !== input.selectionEnd ||
      !this.term?.hasSelection() ||
      !event.clipboardData
    ) {
      return;
    }
    const text = this.term.getSelection();
    if (!text) {
      return;
    }
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
  }

  handleConsoleCopyShortcut(event) {
    if (
      !(event.ctrlKey || event.metaKey) ||
      event.altKey ||
      event.shiftKey ||
      (event.key?.toLowerCase() !== 'c' && event.code !== 'KeyC')
    ) {
      return false;
    }
    const input = $('console-input');
    if (
      input.selectionStart !== input.selectionEnd ||
      !this.term?.hasSelection()
    ) {
      return false;
    }
    const text = this.term.getSelection();
    if (!text) {
      return false;
    }
    event.preventDefault();
    this.writeClipboardText(text).then((copied) => {
      if (!copied) {
        this.showToast(this.t('error.copyFailed'), 'error');
      }
    });
    return true;
  }

  clearConsoleSelectionForKey(event) {
    if (event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }
    switch (event.key) {
      case 'Shift':
      case 'Control':
      case 'Alt':
      case 'Meta':
      case 'CapsLock':
      case 'AltGraph':
      case 'Dead':
      case 'Process':
      case 'Unidentified':
        return;
      default:
        break;
    }
    if (this.term?.hasSelection()) {
      this.term.clearSelection();
    }
  }

  // -------------------------------------------------------------------------
  // Events / DOM

  bindEvents() {
    $('program-input').addEventListener('change', (event) => {
      const [file] = event.target.files;
      event.target.value = '';
      if (file) {
        this.loadProgramFile(file).catch((error) => this.handleUiError(error));
      }
    });
    $('coredump-input').addEventListener('change', (event) => {
      const [file] = event.target.files;
      event.target.value = '';
      if (file) {
        this.loadCoredumpFile(file).catch((error) => this.handleUiError(error));
      }
    });
    $('script-input').addEventListener('change', (event) => {
      const [file] = event.target.files;
      event.target.value = '';
      if (file) {
        this.loadScriptFile(file).catch((error) => this.handleUiError(error));
      }
    });
    $('clear-coredump').addEventListener('click', () => {
      this.clearCoredump().catch((error) => this.handleUiError(error));
    });
    $('coredump-block-select').addEventListener('change', (event) => {
      this.selectCoredumpBlock(Number(event.target.value)).catch((error) =>
        this.handleUiError(error),
      );
    });
    $('clear-script').addEventListener('click', () => {
      this.clearScript().catch((error) => this.handleUiError(error));
    });
    $('script-manager-open').addEventListener('click', () =>
      this.openScriptManager(),
    );
    $('script-manager-close').addEventListener('click', () =>
      this.closeScriptManager(),
    );
    $('script-manager-cancel').addEventListener('click', () =>
      this.closeScriptManager(),
    );
    $('script-modal').addEventListener('click', (event) => {
      if (event.target === $('script-modal')) {
        this.closeScriptManager();
      }
    });
    $('restart').addEventListener('click', () => {
      this.restartGdb().catch((error) => this.handleUiError(error));
    });
    $('language-toggle').addEventListener('click', () => {
      this.setLanguage(this.language === 'zh' ? 'en' : 'zh');
    });

    $('mcp-open').addEventListener('click', () => {
      $('mcp-modal').hidden = false;
      this.renderBridgeStatus();
    });
    $('mcp-close').addEventListener('click', () => {
      $('mcp-modal').hidden = true;
    });
    $('mcp-cancel').addEventListener('click', () => {
      $('mcp-modal').hidden = true;
    });
    $('mcp-modal').addEventListener('click', (event) => {
      if (event.target === $('mcp-modal')) {
        $('mcp-modal').hidden = true;
      }
    });
    $('mcp-connect').addEventListener('click', () => {
      this.toggleBridge().catch((error) =>
        this.showToast(
          error?.message || this.t('error.mcpConnectFailed'),
          'error',
        ),
      );
    });
    $('mcp-modal-toggle').addEventListener('click', () => {
      this.toggleBridge().catch((error) =>
        this.showToast(
          error?.message || this.t('error.mcpConnectFailed'),
          'error',
        ),
      );
    });
    $('mcp-copy-session').addEventListener('click', () => {
      this.copyText(this.bridgeInfo.sessionId, this.t('copy.sessionUuid'));
    });
    $('mcp-copy-url').addEventListener('click', () => {
      this.copyText(this.bridgeInfo.mcpUrl, this.t('copy.mcpUrl'));
    });
    $('mcp-copy-prompt').addEventListener('click', () => {
      this.copyText($('mcp-prompt').value, this.t('copy.prompt'));
    });
    // Keep the MCP debug session alive unless the user explicitly confirms
    // leaving the page. Browsers restrict beforeunload to a generic prompt;
    // custom wording cannot be shown.
    window.addEventListener('beforeunload', (event) => {
      if (!this.bridgeActive()) {
        return;
      }
      event.preventDefault();
      event.returnValue = '';
    });
    const scriptModal = $('script-modal');
    const scriptDropzone = $('script-dropzone');
    let dragDepth = 0;
    const dragHasFiles = (event) =>
      Array.from(event.dataTransfer?.types || []).includes('Files');
    scriptModal.addEventListener('dragenter', (event) => {
      if (!dragHasFiles(event)) {
        return;
      }
      dragDepth += 1;
      scriptDropzone.classList.add('dragover');
    });
    scriptModal.addEventListener('dragleave', (event) => {
      if (!dragHasFiles(event)) {
        return;
      }
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) {
        scriptDropzone.classList.remove('dragover');
      }
    });
    scriptModal.addEventListener('drop', () => {
      dragDepth = 0;
      scriptDropzone.classList.remove('dragover');
    });

    $('clear-console').addEventListener('click', () => this.clearConsole());

    const consoleOutput = $('console-output');
    const consoleInput = $('console-input');

    // Selecting text in the read-only console should not move keyboard focus
    // away from the command input. xterm.js focuses its hidden helper textarea
    // on mousedown (and again after a selection on Linux), so bounce focus
    // back to the input and keep Ctrl+C / Ctrl+V working there.
    consoleOutput.addEventListener('focusin', () => {
      this.focusConsoleInput();
    });
    consoleOutput.addEventListener('mousedown', (event) => {
      if (event.button === 0) {
        this.collapseConsoleInputSelection();
      }
      this.focusConsoleInput();
    });

    consoleInput.addEventListener('mousedown', () => {
      this.term?.clearSelection();
    });
    consoleInput.addEventListener('keydown', (event) =>
      this.handleConsoleKeyDown(event),
    );
    consoleInput.addEventListener('input', () => {
      this.term?.clearSelection();
      if (this.completionContext?.shown) {
        this.hideCompletion();
      }
    });
    consoleInput.addEventListener('blur', () => {
      if (this.completionContext?.shown) {
        this.hideCompletion();
      }
    });
    document.addEventListener('copy', (event) => this.handleConsoleCopy(event));

    document.addEventListener('dragover', (event) => event.preventDefault());
    document.addEventListener('drop', (event) => {
      event.preventDefault();
      dragDepth = 0;
      scriptDropzone.classList.remove('dragover');
      const [file] = event.dataTransfer?.files || [];
      if (!file) {
        return;
      }
      let loading;
      if (/\.gdb$/i.test(file.name)) {
        loading = this.loadScriptFile(file);
      } else if (/\.(log|txt)$/i.test(file.name) || file.type.startsWith('text/')) {
        loading = this.loadCoredumpFile(file);
      } else {
        loading = this.loadProgramFile(file);
      }
      loading.catch((error) => this.handleUiError(error));
    });

    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') {
        return;
      }
      if (!$('script-modal').hidden) {
        this.closeScriptManager();
      } else if (!$('mcp-modal').hidden) {
        $('mcp-modal').hidden = true;
      } else if (this.completionContext) {
        this.hideCompletion();
      }
    });
  }

  // -------------------------------------------------------------------------
  // Status / controls

  get consoleCommandPending() {
    return this.consolePendingCount > 0;
  }

  isRunning() {
    return Boolean(this.running || this.session?.running);
  }

  canRunConsole() {
    return Boolean(
      this.session?.ready &&
        !this.starting &&
        !this.exited &&
        !this.gdbFailed &&
        !this.isRunning() &&
        this.setupPending === 0 &&
        !this.targetOperationInProgress,
    );
  }

  updateAll() {
    this.renderStatus();
    this.updateControls();
    this.renderBridgeStatus();
    this.bridge?.pushState(this.getState());
  }

  renderStatus() {
    const programName = $('program-name');
    programName.textContent = this.program?.name || this.t('console.notLoaded');
    programName.title = this.program?.path || '';

    let stateText = this.t('status.notStarted');
    let stateTone = 'neutral';
    if (this.gdbFailed) {
      stateText = this.t('status.error');
      stateTone = 'error';
    } else if (this.exited) {
      stateText = this.t('status.exited');
      stateTone = 'neutral';
    } else if (this.starting) {
      stateText = this.t('status.starting');
      stateTone = 'busy';
    } else if (this.targetOperationInProgress) {
      stateText = this.t('status.connecting');
      stateTone = 'busy';
    } else if (this.setupPending > 0) {
      stateText = this.t('status.loading');
      stateTone = 'busy';
    } else if (!this.program && this.coredump) {
      stateText = this.t('status.waitingElf');
      stateTone = 'busy';
    } else if (this.targetMode === 'coredump' && this.targetAttached) {
      stateText = this.t('status.snapshot');
      stateTone = 'ok';
    } else if (this.isRunning()) {
      stateText = this.t('status.running');
      stateTone = 'running';
    } else if (this.program && this.coredump && !this.targetAttached) {
      stateText = this.t('status.waitingConnection');
      stateTone = 'busy';
    } else if (this.session?.ready) {
      stateText = this.t('status.ready');
      stateTone = 'ready';
    }
    const consoleStatus = $('console-status');
    consoleStatus.textContent = stateText;
    consoleStatus.dataset.tone = stateTone;

    const gdbStatus = $('gdb-status');
    if (this.starting) {
      gdbStatus.textContent = this.t('gdbStatus.starting');
      gdbStatus.dataset.tone = 'busy';
    } else if (this.gdbFailed) {
      gdbStatus.textContent = this.t('gdbStatus.error');
      gdbStatus.dataset.tone = 'error';
    } else if (this.exited) {
      gdbStatus.textContent = this.t('gdbStatus.exited');
      gdbStatus.dataset.tone = 'neutral';
    } else if (this.session?.ready) {
      gdbStatus.textContent = this.t('gdbStatus.ready');
      gdbStatus.dataset.tone = 'ready';
    } else {
      gdbStatus.textContent = this.t('gdbStatus.notStarted');
      gdbStatus.dataset.tone = 'neutral';
    }

    this.renderCoredumpBlockPicker();
    $('restart').disabled = this.starting || this.setupPending > 0;
    $('clear-coredump').hidden = !this.coredump;
    $('clear-script').hidden = !this.script;
  }

  renderCoredumpBlockPicker() {
    const picker = $('coredump-block-picker');
    const select = $('coredump-block-select');
    if (!picker || !select) {
      return;
    }
    const parsed = this.coredump?.parsed;
    const hasSelectableBlock = Boolean(
      parsed?.blocks?.some((block) => block.sectionCount > 0),
    );
    if (!parsed || parsed.count < 2 || !hasSelectableBlock) {
      picker.hidden = true;
      select.replaceChildren();
      select.title = '';
      this.coredumpBlockOptionsFor = null;
      return;
    }
    if (this.coredumpBlockOptionsFor !== parsed) {
      select.replaceChildren();
      parsed.blocks.forEach((block, index) => {
        const option = document.createElement('option');
        option.value = String(index);
        option.disabled = block.sectionCount === 0;
        const parts = [this.t('block.label', { n: index + 1 })];
        if (block.sectionCount === 0) {
          parts.push(this.t('block.noMemory'));
        } else {
          parts.push(this.t('block.sections', { n: block.sectionCount }));
          parts.push(formatByteSize(block.totalBytes));
        }
        option.textContent = parts.join(' · ');
        select.append(option);
      });
      this.coredumpBlockOptionsFor = parsed;
    }
    picker.hidden = false;
    select.value = String(parsed.selectedIndex);
    select.title = this.t('block.pickerTitle', {
      count: parsed.count,
      selected: parsed.selectedIndex + 1,
    });
  }

  async selectCoredumpBlock(index) {
    const coredump = this.coredump;
    if (!coredump) {
      return;
    }
    const parsed = coredump.parsed;
    if (
      !Number.isInteger(index) ||
      index < 0 ||
      index >= parsed.count ||
      parsed.coredumps[index]?.sectionCount === 0
    ) {
      this.showToast(this.t('block.noValidMemoryToast'), 'error');
      this.renderStatus();
      return;
    }
    if (index === parsed.selectedIndex) {
      this.renderCoredumpBlockPicker();
      return;
    }
    try {
      const modules =
        this.coredumpModules || (await loadCoredumpModules());
      modules.selectBflbCoredumpBlock(parsed, index);
    } catch (error) {
      this.showToast(error.message, 'error');
      this.renderStatus();
      return;
    }
    this.coredump = { ...coredump, parsed };
    const selected = parsed.selected;
    this.writeConsoleSystem(
      this.t('block.switchedConsole', {
        n: index + 1,
        sections: selected.sectionCount,
        size: formatByteSize(selected.totalBytes),
      }),
    );
    this.updateAll();
    this.showToast(
      this.t('block.selectedToast', { n: index + 1 }),
      'success',
    );
    if (this.program) {
      await this.requestGdbSync();
    }
  }

  updateControls() {
    const input = $('console-input');
    const shouldDisable = !this.canRunConsole();
    if (shouldDisable && document.activeElement === input) {
      this.restoreConsoleFocus = true;
    }
    if (input.disabled !== shouldDisable) {
      input.disabled = shouldDisable;
    }
    if (!shouldDisable && this.restoreConsoleFocus) {
      this.restoreConsoleFocus = false;
      requestAnimationFrame(() => {
        if (this.canRunConsole() && document.activeElement !== input) {
          input.focus();
        }
      });
    }
    const blockSelect = $('coredump-block-select');
    if (blockSelect) {
      blockSelect.disabled =
        this.starting ||
        this.setupPending > 0 ||
        this.targetOperationInProgress ||
        this.isRunning();
    }
    if (this.starting) {
      input.placeholder = this.t('placeholder.gdbStarting');
    } else if (this.gdbFailed) {
      input.placeholder = this.t('placeholder.gdbError');
    } else if (this.exited) {
      input.placeholder = this.t('placeholder.gdbExited');
    } else if (this.isRunning()) {
      input.placeholder = this.t('placeholder.running');
    } else if (this.targetOperationInProgress) {
      input.placeholder = this.t('placeholder.connectingTarget');
    } else if (this.setupPending > 0) {
      input.placeholder = this.t('placeholder.loadingFiles');
    } else if (this.coredump && this.targetMode === 'coredump') {
      input.placeholder = this.t('placeholder.coredumpSnapshot');
    } else if (!this.session?.ready) {
      input.placeholder = this.t('placeholder.gdbNotStarted');
    } else {
      input.placeholder = this.t('placeholder.console');
    }
  }

  handleUiError(error) {
    const message = error?.message || String(error);
    this.writeConsoleError(message);
    this.showToast(message, 'error');
  }

  showToast(message, tone = 'info') {
    const toast = $('toast');
    toast.textContent = message;
    toast.dataset.tone = tone;
    toast.hidden = false;
    if (this.toastTimer) {
      clearTimeout(this.toastTimer);
    }
    this.toastTimer = setTimeout(() => {
      toast.hidden = true;
      this.toastTimer = null;
    }, 3600);
  }

  // -------------------------------------------------------------------------
  // File loading / program lifecycle

  restoreUserScripts() {
    try {
      const raw = localStorage.getItem(SCRIPT_LIBRARY_KEY);
      if (!raw) {
        return;
      }
      const data = JSON.parse(raw);
      const entries = Array.isArray(data)
        ? data
        : Array.isArray(data?.scripts)
          ? data.scripts
          : [];
      this.userScripts = entries
        .filter(
          (entry) =>
            entry &&
            typeof entry.id === 'string' &&
            typeof entry.name === 'string' &&
            typeof entry.text === 'string',
        )
        .map((entry) => ({
          id: entry.id,
          name: safeScriptName(entry.name),
          text: entry.text,
        }));
    } catch {
      this.userScripts = [];
      try {
        localStorage.removeItem(SCRIPT_LIBRARY_KEY);
      } catch {
        // ignore
      }
    }
  }

  restoreScriptLibrary() {
    this.restoreUserScripts();
    try {
      const raw = localStorage.getItem(SCRIPT_STORAGE_KEY);
      if (!raw) {
        return;
      }
      const stored = JSON.parse(raw);
      if (typeof stored?.name !== 'string' || typeof stored?.text !== 'string') {
        localStorage.removeItem(SCRIPT_STORAGE_KEY);
        return;
      }
      const name = safeScriptName(stored.name || 'script.gdb');
      const kind = stored.kind === 'builtin' ? 'builtin' : 'user';
      const id =
        typeof stored.id === 'string' && stored.id
          ? stored.id
          : `${kind}:${name}`;
      this.script = {
        kind,
        id,
        name,
        path: SCRIPT_PATH,
        bytes: new TextEncoder().encode(stored.text),
      };
      if (kind === 'user') {
        const existing = this.userScripts.find((entry) => entry.id === id);
        if (existing) {
          existing.name = name;
          existing.text = stored.text;
        } else {
          this.userScripts.push({ id, name, text: stored.text });
        }
        this.saveUserScripts();
      }
    } catch {
      try {
        localStorage.removeItem(SCRIPT_STORAGE_KEY);
      } catch {
        // Storage may be unavailable in sandboxed contexts.
      }
    }
  }

  saveUserScripts() {
    try {
      localStorage.setItem(
        SCRIPT_LIBRARY_KEY,
        JSON.stringify({ scripts: this.userScripts }),
      );
    } catch {
      // Keep the scripts in memory if browser storage is unavailable.
    }
  }

  persistScript(text) {
    if (!this.script) {
      return;
    }
    try {
      localStorage.setItem(
        SCRIPT_STORAGE_KEY,
        JSON.stringify({
          name: this.script.name,
          kind: this.script.kind,
          id: this.script.id,
          text,
        }),
      );
    } catch {
      // Keep the script in memory even if browser storage is unavailable.
    }
  }

  clearStoredScript() {
    try {
      localStorage.removeItem(SCRIPT_STORAGE_KEY);
    } catch {
      // ignore
    }
  }

  async loadScriptManifest() {
    try {
      const response = await fetch(SCRIPT_MANIFEST_URL);
      if (!response.ok) {
        throw new Error(`${response.status} ${response.statusText}`);
      }
      const data = await response.json();
      const entries = Array.isArray(data?.scripts) ? data.scripts : [];
      this.builtinScripts = entries
        .filter(
          (entry) =>
            entry &&
            typeof entry.id === 'string' &&
            typeof entry.name === 'string' &&
            typeof entry.file === 'string',
        )
        .map((entry) => ({
          id: entry.id,
          kind: 'builtin',
          name: safeScriptName(entry.name),
          description:
            typeof entry.description === 'string' ? entry.description : '',
          descriptionEn:
            typeof entry.description_en === 'string'
              ? entry.description_en
              : '',
          default: entry.default === true,
          url: new URL(entry.file, SCRIPT_MANIFEST_URL).href,
        }));
    } catch (error) {
      this.builtinScripts = [];
      this.writeConsoleError(
        this.t('script.manifestFailed', { error: error.message }),
      );
    } finally {
      this.scriptManifestLoaded = true;
      this.renderScriptManager();
    }
    if (!this.script && this.builtinScripts.length) {
      const entry =
        this.builtinScripts.find((item) => item.default) ||
        this.builtinScripts[0];
      await this.loadBuiltinScript(entry, { defaultLoad: true });
    }
  }

  openScriptManager() {
    this.renderScriptManager();
    $('script-modal').hidden = false;
  }

  closeScriptManager() {
    $('script-modal').hidden = true;
  }

  renderScriptManager() {
    const builtinList = $('builtin-script-list');
    const userList = $('user-script-list');
    if (!builtinList || !userList) {
      return;
    }
    const builtinCount = $('builtin-script-count');
    const userCount = $('user-script-count');
    if (builtinCount) {
      builtinCount.textContent = String(this.builtinScripts.length);
    }
    if (userCount) {
      userCount.textContent = String(this.userScripts.length);
    }

    builtinList.replaceChildren();
    if (!this.scriptManifestLoaded) {
      builtinList.append(
        element('div', 'script-empty', this.t('script.loadingList')),
      );
    } else if (!this.builtinScripts.length) {
      builtinList.append(
        element('div', 'script-empty', this.t('script.noneBuiltin')),
      );
    } else {
      for (const entry of this.builtinScripts) {
        builtinList.append(this.makeScriptRow(entry, true));
      }
    }

    userList.replaceChildren();
    if (!this.userScripts.length) {
      userList.append(
        element(
          'div',
          'script-empty',
          this.t('script.noneUser'),
        ),
      );
    } else {
      for (const entry of this.userScripts) {
        userList.append(this.makeScriptRow(entry, false));
      }
    }
  }

  makeScriptRow(entry, builtin) {
    const kind = builtin ? 'builtin' : 'user';
    const active =
      this.script?.kind === kind && this.script?.id === entry.id;
    const row = element('div', `script-row${active ? ' active' : ''}`);
    row.dataset.scriptId = entry.id;
    const main = element('div', 'script-row-main');
    const nameLine = element('div', 'script-row-name');
    nameLine.append(element('span', '', entry.name));
    if (active) {
      nameLine.append(
        element('span', 'script-badge', this.t('script.loadedBadge')),
      );
    }
    main.append(nameLine);
    const description =
      this.language === 'en'
        ? entry.descriptionEn || entry.description
        : entry.description || entry.descriptionEn;
    main.append(
      element(
        'div',
        'script-row-desc',
        description ||
          this.t(builtin ? 'script.builtinFallback' : 'script.userFallback'),
      ),
    );
    const actions = element('div', 'script-row-actions');
    const loadButton = element(
      'button',
      'btn tiny script-load',
      this.t(active ? 'script.reload' : 'script.load'),
    );
    loadButton.type = 'button';
    loadButton.addEventListener('click', () => {
      const loading = builtin
        ? this.loadBuiltinScript(entry)
        : this.loadUserScript(entry);
      loading.catch((error) => this.handleUiError(error));
    });
    actions.append(loadButton);
    if (!builtin) {
      const removeButton = element(
        'button',
        'btn tiny ghost script-delete',
        this.t('script.delete'),
      );
      removeButton.type = 'button';
      removeButton.title = this.t('script.removeTitle', { name: entry.name });
      removeButton.addEventListener('click', () => {
        this.removeUserScript(entry.id).catch((error) =>
          this.handleUiError(error),
        );
      });
      actions.append(removeButton);
    }
    row.append(main, actions);
    return row;
  }

  async setActiveScript({ kind, id, name, text }) {
    const script = {
      kind,
      id,
      name: safeScriptName(name),
      path: SCRIPT_PATH,
      bytes: new TextEncoder().encode(text),
    };
    this.script = script;
    this.persistScript(text);
    this.renderStatus();
    this.renderScriptManager();
    this.updateAll();
    await this.requestGdbSync();
    this.showToast(
      this.t('script.loadedToast', { name: script.name }),
      'success',
    );
    return script;
  }

  async loadUserScript(entry) {
    return this.setActiveScript({
      kind: 'user',
      id: entry.id,
      name: entry.name,
      text: entry.text,
    });
  }

  async loadBuiltinScript(entry, { defaultLoad = false } = {}) {
    try {
      const response = await fetch(entry.url);
      if (!response.ok) {
        throw new Error(`${response.status} ${response.statusText}`);
      }
      const text = await response.text();
      if (defaultLoad && this.script) {
        return;
      }
      await this.setActiveScript({
        kind: 'builtin',
        id: entry.id,
        name: entry.name,
        text,
      });
    } catch (error) {
      this.writeConsoleError(
        this.t('script.loadFailed', { error: error.message }),
      );
      this.showToast(
        this.t('script.loadFailed', { error: error.message }),
        'error',
      );
    }
  }

  async removeUserScript(id) {
    const wasActive = this.script?.kind === 'user' && this.script.id === id;
    this.userScripts = this.userScripts.filter((entry) => entry.id !== id);
    this.saveUserScripts();
    if (wasActive) {
      this.script = null;
      this.clearStoredScript();
      this.renderStatus();
      this.updateAll();
    }
    this.renderScriptManager();
    this.showToast(this.t('script.removedToast'), 'success');
  }

  enqueueSetup(task) {
    this.setupPending += 1;
    this.updateAll();
    const result = this.setupQueue.then(task, task);
    this.setupQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result.finally(() => {
      this.setupPending = Math.max(0, this.setupPending - 1);
      this.updateAll();
    });
  }

  requestGdbSync() {
    return this.enqueueSetup(() => this.syncGdbState());
  }

  async ensureGdbReady() {
    while (true) {
      if (this.session?.ready && !this.exited && !this.gdbFailed) {
        return this.session;
      }
      if (this.starting && this.startPromise) {
        await this.startPromise;
        continue;
      }
      throw new Error(this.t('error.gdbNotReady'));
    }
  }

  writeGdbFile(path, bytes) {
    const worker = this.worker;
    if (!worker) {
      return Promise.reject(new Error(this.t('error.gdbNotStarted')));
    }
    const id = ++this.fileRequestId;
    return new Promise((resolve, reject) => {
      this.fileRequests.set(id, { resolve, reject });
      const data = bytes.slice();
      worker.postMessage(
        { type: 'file', id, path, data: data.buffer },
        [data.buffer],
      );
    });
  }

  needsGdbSync() {
    const programReady = Boolean(
      this.program && this.programLoaded === this.program,
    );
    return Boolean(
      (this.program && this.programLoaded !== this.program) ||
        (this.coredump &&
          programReady &&
          !(
            this.targetMode === 'coredump' &&
            this.targetAttached &&
            this.attachedCoredump === this.coredump &&
            this.attachedProgram === this.program
          )) ||
        (!this.coredump && this.targetMode === 'coredump') ||
        (this.script && this.sourcedScript !== this.script),
    );
  }

  async loadProgramFile(file) {
    if (!file) {
      return;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    this.program = {
      name: file.name,
      path: `/programs/${safeBaseName(file.name)}`,
      bytes,
    };
    this.updateAll();
    await this.requestGdbSync();
    return this.program;
  }

  async loadCoredumpFile(source) {
    const name =
      typeof source === 'string'
        ? 'coredump.log'
        : source?.name || 'coredump.log';
    let text;
    let modules;
    let parsed;
    try {
      if (typeof source === 'string') {
        text = source;
      } else if (source && typeof source.text === 'function') {
        text = await source.text();
      } else {
        throw new Error(this.t('coredump.unsupportedInput'));
      }
      modules = await loadCoredumpModules();
      parsed = modules.parseBflbCoredumpLog(text);
    } catch (error) {
      this.writeConsoleError(
        this.t('coredump.parseFailed', { error: error.message }),
      );
      this.showToast(
        this.t('coredump.parseFailed', { error: error.message }),
        'error',
      );
      return null;
    }
    if (!parsed.blocks.some((block) => block.sectionCount > 0)) {
      const message = this.t('coredump.noValidSections');
      this.writeConsoleError(
        this.t('coredump.parseFailed', { error: message }),
      );
      this.showToast(
        this.t('coredump.parseFailed', { error: message }),
        'error',
      );
      return null;
    }
    this.coredumpModules = modules;
    this.coredump = { name, parsed };
    this.updateAll();
    if (!this.program) {
      this.showToast(this.t('coredump.parsedSelectElf'), 'success');
      return parsed;
    }
    await this.requestGdbSync();
    return parsed;
  }

  async loadScriptFile(source) {
    const name = safeScriptName(
      typeof source === 'string' ? 'script.gdb' : source?.name || 'script.gdb',
    );
    let text;
    try {
      if (typeof source === 'string') {
        text = source;
      } else if (source && typeof source.text === 'function') {
        text = await source.text();
      } else {
        throw new Error(this.t('script.unsupportedInput'));
      }
    } catch (error) {
      this.writeConsoleError(
        this.t('script.readFailed', { error: error.message }),
      );
      this.showToast(
        this.t('script.readFailed', { error: error.message }),
        'error',
      );
      return null;
    }
    const id = `user:${name}`;
    const existing = this.userScripts.find((entry) => entry.id === id);
    if (existing) {
      existing.name = name;
      existing.text = text;
    } else {
      this.userScripts.push({ id, name, text });
    }
    this.saveUserScripts();
    return this.setActiveScript({ kind: 'user', id, name, text });
  }

  async clearScript() {
    if (!this.script) {
      this.updateAll();
      return;
    }
    this.script = null;
    this.clearStoredScript();
    this.renderStatus();
    this.renderScriptManager();
    this.updateAll();
    this.showToast(this.t('script.clearedToast'), 'success');
  }

  async clearCoredump() {
    if (!this.coredump) {
      this.updateAll();
      return;
    }
    this.coredump = null;
    this.renderStatus();
    this.updateAll();
    await this.requestGdbSync();
  }

  async restartGdb() {
    const started = await this.startGdb();
    if (!started) {
      return;
    }
    if (this.program || this.coredump || this.script) {
      await this.requestGdbSync();
    }
  }

  teardownGdb() {
    const session = this.session;
    this.session = null;
    if (session) {
      try {
        session.close(new Error(this.t('error.sessionRestarted')));
      } catch {
        // The session may already be closed.
      }
    }
    const worker = this.worker;
    this.worker = null;
    if (worker) {
      try {
        worker.terminate();
      } catch {
        // ignore
      }
    }
    this.coredumpServer = null;
    this.consolePendingCount = 0;
    this.rejectFileRequests(new Error(this.t('error.sessionRestarted')));
    this.hideCompletion();
  }

  rejectFileRequests(error) {
    for (const request of this.fileRequests.values()) {
      request.reject(error);
    }
    this.fileRequests.clear();
  }

  startGdb() {
    const promise = this.startGdbInternal();
    this.startPromise = promise;
    return promise;
  }

  async startGdbInternal() {
    const gen = ++this.generation;
    this.teardownGdb();
    this.starting = true;
    this.gdbFailed = false;
    this.exited = false;
    this.running = false;
    this.targetMode = 'none';
    this.targetAttached = false;
    this.targetOperationInProgress = false;
    this.programLoaded = null;
    this.attachedCoredump = null;
    this.attachedProgram = null;
    this.sourcedScript = null;
    this.coredumpServer = null;
    this.clearConsole();
    this.updateAll();

    this.writeConsoleSystem(this.t('console.startingGdb'));
    const worker = new Worker('gdb-worker.js');
    this.worker = worker;
    let session;
    session = new MiSession({
      sendText: (text) => {
        if (this.worker === worker) {
          worker.postMessage({ type: 'stdin', text });
        }
      },
      onStream: (record) => {
        if (this.session === session) {
          this.handleStream(record);
        }
      },
      onAsync: (record) => {
        if (this.session === session) {
          this.handleAsync(record);
        }
      },
      onUnknown: (record) => {
        if (this.session === session) {
          this.handleUnknown(record);
        }
      },
      onStderr: (text) => {
        if (this.session === session) {
          this.handleStderr(text);
        }
      },
      onExit: () => {
        if (this.session === session) {
          this.handleGdbExit();
        }
      },
    });
    this.session = session;
    worker.onmessage = (event) => {
      if (this.worker === worker && gen === this.generation) {
        this.handleWorkerMessage(event.data);
      }
    };
    worker.onerror = (event) => {
      if (this.worker === worker && gen === this.generation) {
        this.failGdb(new Error(event.message || this.t('error.worker')));
      }
    };

    const args = ['-nx', '--quiet', '--interpreter=mi3'];
    worker.postMessage({ type: 'start', wasmUrl, args });

    try {
      await session.waitReady();
    } catch (error) {
      if (gen === this.generation) {
        this.failGdb(error);
      }
      return false;
    }
    if (gen !== this.generation || this.session !== session) {
      return false;
    }

    for (const command of [
      '-gdb-set pagination off',
      '-gdb-set confirm off',
    ]) {
      try {
        await session.command(command);
      } catch (error) {
        if (gen !== this.generation || this.session !== session) {
          return false;
        }
        this.writeConsoleError(error.message);
      }
    }
    if (gen !== this.generation || this.session !== session || this.exited) {
      return false;
    }
    this.starting = false;
    this.writeConsoleSystem(this.t('console.gdbStarted'));
    this.updateAll();
    return true;
  }

  failGdb(error) {
    if (this.gdbFailed) {
      return;
    }
    this.gdbFailed = true;
    this.starting = false;
    this.exited = true;
    this.running = false;
    this.targetMode = 'none';
    this.targetAttached = false;
    this.targetOperationInProgress = false;
    this.consolePendingCount = 0;
    this.programLoaded = null;
    this.attachedCoredump = null;
    this.attachedProgram = null;
    this.sourcedScript = null;
    this.rejectFileRequests(error);
    const session = this.session;
    this.session = null;
    if (session) {
      try {
        session.close(error);
      } catch {
        // ignore
      }
    }
    const worker = this.worker;
    this.worker = null;
    if (worker) {
      try {
        worker.terminate();
      } catch {
        // ignore
      }
    }
    this.coredumpServer = null;
    this.writeConsoleError(
      this.t('error.gdbError', { error: error.message }),
    );
    this.showToast(this.t('error.gdbErrorToast'), 'error');
    this.updateAll();
  }

  handleGdbExit() {
    if (!this.session && this.exited) {
      return;
    }
    this.exited = true;
    this.starting = false;
    this.running = false;
    this.targetMode = 'none';
    this.targetAttached = false;
    this.targetOperationInProgress = false;
    this.consolePendingCount = 0;
    this.programLoaded = null;
    this.attachedCoredump = null;
    this.attachedProgram = null;
    this.sourcedScript = null;
    this.rejectFileRequests(new Error(this.t('console.gdbExited')));
    const session = this.session;
    this.session = null;
    if (session) {
      try {
        session.close(new Error(this.t('console.gdbExited')));
      } catch {
        // ignore
      }
    }
    const worker = this.worker;
    this.worker = null;
    if (worker) {
      try {
        worker.terminate();
      } catch {
        // ignore
      }
    }
    this.coredumpServer = null;
    this.writeConsoleSystem(this.t('console.gdbExited'));
    this.updateAll();
  }

  handleWorkerMessage(message) {
    switch (message.type) {
      case 'stdout':
        this.session?.feed(message.text);
        break;
      case 'stderr':
        this.session?.feedStderr(message.text);
        break;
      case 'coredump':
        this.coredumpServer?.receive(message.data);
        break;
      case 'file-written': {
        const request = this.fileRequests.get(message.id);
        if (request) {
          this.fileRequests.delete(message.id);
          request.resolve();
        }
        break;
      }
      case 'file-error': {
        const request = this.fileRequests.get(message.id);
        if (request) {
          this.fileRequests.delete(message.id);
          request.reject(
            new Error(message.message || this.t('error.writeFile')),
          );
        }
        break;
      }
      case 'exited':
        this.handleGdbExit();
        break;
      case 'error':
        this.failGdb(new Error(message.message));
        break;
      default:
        break;
    }
  }

  // -------------------------------------------------------------------------
  // Target connection

  async detachTarget(session) {
    if (!this.targetAttached && this.targetMode === 'none') {
      this.coredumpServer = null;
      this.attachedCoredump = null;
      this.attachedProgram = null;
      return;
    }
    if (this.targetAttached) {
      try {
        await session.command('-target-detach');
      } catch (error) {
        if (this.session === session) {
          this.writeConsoleError(
            this.t('error.detachFailed', { error: error.message }),
          );
        }
      }
    }
    this.targetMode = 'none';
    this.targetAttached = false;
    this.coredumpServer = null;
    this.attachedCoredump = null;
    this.attachedProgram = null;
    this.updateAll();
  }

  async syncGdbState() {
    const session = await this.ensureGdbReady();
    const gen = this.generation;
    if (this.isRunning()) {
      throw new Error(this.t('error.targetRunningChange'));
    }
    const program = this.program;
    const coredump = this.coredump;
    const script = this.script;

    if (program && this.programLoaded !== program) {
      await this.detachTarget(session);
      if (gen !== this.generation || this.session !== session) {
        return;
      }
      this.writeConsoleSystem(
        this.t('console.loadElf', { name: program.name }),
      );
      try {
        await this.writeGdbFile(program.path, program.bytes);
        await session.command(
          `-file-exec-and-symbols ${miQuote(program.path)}`,
        );
        this.programLoaded = program;
      } catch (error) {
        if (gen === this.generation && this.session === session) {
          this.programLoaded = null;
          this.writeConsoleError(
            this.t('error.loadElfFailed', { error: error.message }),
          );
          this.showToast(this.t('error.loadElfFailedToast'), 'error');
        }
      }
      this.updateAll();
    }
    if (gen !== this.generation || this.session !== session) {
      return;
    }

    const programReady = Boolean(program && this.programLoaded === program);
    if (coredump && programReady) {
      const attached =
        this.targetMode === 'coredump' &&
        this.targetAttached &&
        this.attachedCoredump === coredump &&
        this.attachedProgram === program;
      if (!attached) {
        if (this.targetAttached || this.targetMode !== 'none') {
          await this.detachTarget(session);
        }
        if (gen !== this.generation || this.session !== session) {
          return;
        }
        await this.attachCoredumpTarget(session, program, coredump);
      }
    } else if (!coredump && this.targetMode === 'coredump') {
      await this.detachTarget(session);
    }
    if (gen !== this.generation || this.session !== session) {
      return;
    }

    if (script && this.sourcedScript !== script) {
      this.writeConsoleSystem(
        this.t('console.loadScript', { name: script.name }),
      );
      try {
        await this.writeGdbFile(script.path, script.bytes);
        await session.command(miConsoleCommand(`source ${script.path}`));
        this.sourcedScript = script;
      } catch (error) {
        if (gen === this.generation && this.session === session) {
          this.sourcedScript = script;
          this.writeConsoleError(
            this.t('console.loadScriptFailed', { error: error.message }),
          );
          this.showToast(this.t('error.loadScriptFailedToast'), 'error');
        }
      }
      this.updateAll();
    }
  }

  async attachCoredumpTarget(session, program, coredump) {
    if (!program || !coredump) {
      return false;
    }
    const gen = this.generation;
    if (this.session !== session || gen !== this.generation) {
      return false;
    }
    const modules =
      this.coredumpModules || (await loadCoredumpModules());
    this.coredumpModules = modules;
    if (this.session !== session || gen !== this.generation) {
      return false;
    }
    const worker = this.worker;
    let server;
    try {
      server = new modules.CoredumpRspServer({
        parsed: coredump.parsed,
        elfBytes: program.bytes,
        onSend: (bytes) => {
          if (this.worker === worker && gen === this.generation) {
            worker.postMessage(
              { type: 'coredumpRemote', data: bytes },
              [bytes.buffer],
            );
          }
        },
      });
    } catch (error) {
      this.writeConsoleError(
        this.t('error.createCoredumpTarget', { error: error.message }),
      );
      this.showToast(this.t('error.createCoredumpTargetToast'), 'error');
      this.updateAll();
      return false;
    }
    this.coredumpServer = server;
    this.targetMode = 'coredump';
    this.targetAttached = false;
    this.targetOperationInProgress = true;
    this.attachedCoredump = null;
    this.attachedProgram = null;
    this.updateAll();
    this.writeConsoleSystem(this.t('console.autoConnectCoredump'));

    try {
      await session.command('-target-select remote /dev/coredump');
      if (gen !== this.generation) {
        return false;
      }
      this.targetAttached = true;
      this.attachedCoredump = coredump;
      this.attachedProgram = program;
      this.updateAll();
      return true;
    } catch (error) {
      if (gen === this.generation) {
        this.targetMode = 'none';
        this.targetAttached = false;
        this.coredumpServer = null;
        this.attachedCoredump = null;
        this.attachedProgram = null;
        this.writeConsoleError(
          this.t('error.connectCoredumpFailed', { error: error.message }),
        );
        this.showToast(
          this.t('error.connectCoredumpFailedToast'),
          'error',
        );
        this.updateAll();
      }
      return false;
    } finally {
      if (gen === this.generation) {
        this.targetOperationInProgress = false;
        this.updateAll();
      }
    }
  }

  // -------------------------------------------------------------------------
  // Session events

  handleStream(record) {
    if (record.stream === 'log') {
      this.writeConsoleRaw(`\x1b[33m${record.text}\x1b[0m`);
    } else {
      this.writeConsoleRaw(record.text);
    }
  }

  handleStderr(text) {
    this.writeConsoleRaw(`\x1b[33m${text}\x1b[0m`);
  }

  handleUnknown(record) {
    if (record.type === 'unknown' && record.line) {
      this.writeConsoleRaw(`\x1b[90m${record.line}\x1b[0m\r\n`);
    }
  }

  handleAsync(record) {
    if (record.kind !== '*') {
      return;
    }
    if (record.class === 'running') {
      this.running = true;
      this.updateAll();
      return;
    }
    if (record.class !== 'stopped') {
      return;
    }
    this.running = false;
    this.updateAll();
    if (this.setupPending === 0 && this.needsGdbSync()) {
      this.requestGdbSync().catch((error) => this.handleUiError(error));
    }
  }

  // -------------------------------------------------------------------------
  // Console

  async runConsoleCommand(command, { captureOutput = false, label = 'gdb' } = {}) {
    const text = String(command).trim();
    if (!text) {
      return;
    }
    if (!this.canRunConsole() || !this.session) {
      throw new Error(this.t('error.sessionUnavailable'));
    }
    const session = this.session;
    const gen = this.generation;
    const output = [];
    let streamTail = '';
    this.consolePendingCount += 1;
    this.updateAll();
    this.writeConsoleCommand(text, label);
    try {
      await session.command(miConsoleCommand(text), {
        onStream: (record) => {
          if (typeof record.text !== 'string') {
            return;
          }
          if (captureOutput) {
            output.push(record.text);
          }
          streamTail = `${streamTail}${record.text}`.slice(-8192);
        },
      });
      if (gen === this.generation && this.session === session) {
        this.running = Boolean(session.running);
        this.updateAll();
      }
      return captureOutput ? output.join('') : undefined;
    } catch (error) {
      if (captureOutput && error && typeof error === 'object') {
        error.output = output.join('');
      }
      const message = error?.message || String(error);
      // CLI commands echo their error through the console stream and also
      // report it in the MI result record. Avoid printing the same message
      // twice when the stream already contained it.
      const normalizedMessage = message.replace(/\s+/g, ' ').trim();
      const alreadyPrinted =
        normalizedMessage.length > 0 &&
        streamTail.replace(/\s+/g, ' ').trim().includes(normalizedMessage);
      if (
        this.session === session &&
        gen === this.generation &&
        !this.exited &&
        !alreadyPrinted
      ) {
        this.writeConsoleError(message);
      }
      throw error;
    } finally {
      if (gen === this.generation) {
        if (this.consolePendingCount > 0) {
          this.consolePendingCount -= 1;
        }
        this.running = Boolean(this.session?.running);
        this.updateAll();
      }
    }
  }

  async waitUntilCommandable(deadline) {
    while (Date.now() < deadline) {
      if (this.gdbFailed) {
        throw new Error(this.t('error.gdbStartFailed'));
      }
      if (this.exited) {
        throw new Error(this.t('error.gdbExited'));
      }
      if (this.canRunConsole() && this.session) {
        return;
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
    if (this.isRunning()) {
      throw new Error(this.t('error.targetRunningCommand'));
    }
    if (this.setupPending > 0 || this.starting) {
      throw new Error(this.t('error.gdbBusy'));
    }
    throw new Error(this.t('error.sessionUnavailable'));
  }

  async runAgentCommand(command, timeoutSeconds) {
    const text = String(command ?? '').trim();
    if (!text) {
      throw new Error(this.t('error.emptyCommand'));
    }
    if (/[\r\n\x00]/.test(text)) {
      throw new Error(this.t('error.multilineCommand'));
    }
    const seconds =
      Number.isFinite(timeoutSeconds) && timeoutSeconds > 0
        ? Math.min(Math.max(timeoutSeconds, 1), 300)
        : 30;
    const deadline = Date.now() + seconds * 1000;
    await this.waitUntilCommandable(deadline);
    let timer = null;
    let execution;
    try {
      execution = this.runConsoleCommand(text, {
        captureOutput: true,
        label: 'mcp',
      });
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(this.t('error.commandTimeout', { seconds })));
        }, Math.max(1, deadline - Date.now()));
      });
      return await Promise.race([execution, timeout]);
    } catch (error) {
      const details = typeof error?.output === 'string' ? error.output.trim() : '';
      if (details) {
        throw new Error(`${error.message}\n${details}`);
      }
      throw error;
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
      if (execution) {
        execution.catch(() => {});
      }
    }
  }

  async discoverBridgeConfig() {
    if (this.bridgeConfig) {
      return this.bridgeConfig;
    }
    let config;
    try {
      config = await discoverSessionBridge();
    } catch {
      return null;
    }
    if (!config) {
      return null;
    }
    this.bridgeConfig = config;
    this.bridgeInfo = {
      enabled: true,
      state: 'idle',
      sessionId: '',
      mcpUrl: config.mcpUrl,
      lastError: '',
    };
    this.renderBridgeStatus();
    return config;
  }

  bridgeActive() {
    if (!this.bridge || this.bridge.stopped) {
      return false;
    }
    return !['idle', 'stopped', 'disabled'].includes(this.bridgeInfo.state);
  }

  ensureBridge() {
    if (this.bridge) {
      return this.bridge;
    }
    if (!this.bridgeConfig) {
      return null;
    }
    const config = this.bridgeConfig;
    const bridge = new SessionBridge({
      websocketUrl: config.websocketUrl,
      mcpUrl: config.mcpUrl,
      getState: () => this.getState(),
      execute: (command, timeoutSeconds) =>
        this.runAgentCommand(command, timeoutSeconds),
      onStatus: (info) => {
        this.bridgeInfo = info;
        this.renderBridgeStatus();
      },
    });
    this.bridge = bridge;
    this.bridgeInfo = bridge.info();
    return bridge;
  }

  async startBridge() {
    if (this.startingBridge || this.bridgeActive()) {
      return;
    }
    if (!window.WebSocket) {
      this.showToast(this.t('error.websocketUnsupported'), 'error');
      return;
    }
    this.startingBridge = true;
    try {
      const config = await this.discoverBridgeConfig();
      if (!config) {
        this.showToast(this.t('error.bridgeUnavailable'), 'error');
        return;
      }
      const bridge = this.ensureBridge();
      if (bridge && (bridge.stopped || !bridge.started)) {
        bridge.start();
      }
      this.renderBridgeStatus();
    } finally {
      this.startingBridge = false;
    }
  }

  stopBridge() {
    if (this.bridge) {
      this.bridge.stop();
    }
    this.renderBridgeStatus();
  }

  async toggleBridge() {
    if (this.bridgeActive()) {
      this.stopBridge();
    } else {
      await this.startBridge();
    }
  }

  bridgeStatusText() {
    switch (this.bridgeInfo.state) {
      case 'open':
        return this.t('bridge.connected');
      case 'connecting':
        return this.t('bridge.connecting');
      case 'handshake':
        return this.t('bridge.handshake');
      case 'error':
        return this.t('bridge.error');
      case 'disconnected':
        return this.t('bridge.disconnected');
      case 'idle':
      case 'stopped':
      case 'disabled':
        return this.t('bridge.notConnected');
      default:
        return this.t('bridge.notConnected');
    }
  }

  renderBridgeStatus() {
    const button = $('mcp-open');
    const pill = $('mcp-pill');
    const connectButton = $('mcp-connect');
    const modalToggle = $('mcp-modal-toggle');
    const keepalive = $('mcp-keepalive');
    if (!button || !pill) {
      return;
    }
    const info = this.bridgeInfo;
    if (!info?.enabled) {
      button.hidden = true;
      pill.hidden = true;
      if (connectButton) {
        connectButton.hidden = false;
        connectButton.textContent = this.t('header.allowAgent');
      }
      if (modalToggle) modalToggle.hidden = true;
      if (keepalive) keepalive.hidden = true;
      return;
    }
    button.hidden = false;
    pill.hidden = false;
    const active = this.bridgeActive();
    if (keepalive) keepalive.hidden = !active;
    const toggleLabel = active
      ? this.t('bridge.disconnectAgent')
      : this.t('header.allowAgent');
    if (connectButton) {
      connectButton.hidden = false;
      connectButton.textContent = toggleLabel;
    }
    if (modalToggle) {
      modalToggle.hidden = false;
      modalToggle.textContent = toggleLabel;
    }
    pill.textContent = this.t('bridge.pill', {
      status: this.bridgeStatusText(),
    });
    let tone = 'neutral';
    if (info.state === 'open') {
      tone = 'ready';
    } else if (info.state === 'connecting' || info.state === 'handshake') {
      tone = 'busy';
    } else if (info.state === 'disconnected' || info.state === 'error') {
      tone = 'error';
    }
    pill.dataset.tone = tone;

    const modalPill = $('mcp-modal-status');
    if (modalPill) {
      modalPill.textContent = this.bridgeStatusText();
      modalPill.dataset.tone = tone;
    }
    const sessionInput = $('mcp-session-id');
    if (sessionInput) {
      sessionInput.value =
        info.sessionId ||
        (info.state === 'connecting' || info.state === 'handshake'
          ? this.t('bridge.connectingEllipsis')
          : '');
    }
    const urlInput = $('mcp-url');
    if (urlInput) {
      urlInput.value = info.mcpUrl || '';
    }
    const copySession = $('mcp-copy-session');
    if (copySession) {
      copySession.disabled = !info.sessionId;
    }
    const copyUrl = $('mcp-copy-url');
    if (copyUrl) {
      copyUrl.disabled = !info.mcpUrl;
    }
    this.renderMcpPrompt();
  }

  buildMcpPrompt() {
    const info = this.bridgeInfo;
    if (!info?.sessionId) {
      return '';
    }
    const state = this.getState();
    const program = state.program
      ? this.t(
          state.programLoaded
            ? 'mcpPrompt.programLoaded'
            : 'mcpPrompt.programSelected',
          { name: state.program },
        )
      : this.t('mcpPrompt.noProgram');
    const coredump = state.coredump
      ? this.t('mcpPrompt.coredump', {
          name: state.coredump.name,
          blocks: state.coredump.blocks,
          selected: state.coredump.selectedIndex + 1,
          sections: state.coredump.sections,
        })
      : this.t('mcpPrompt.noProgram');
    const script = state.script?.name || this.t('mcpPrompt.noScript');
    const gdb = state.gdbExited
      ? this.t('mcpPrompt.gdbExited')
      : state.gdbReady
        ? this.t('mcpPrompt.gdbReady')
        : state.starting
          ? this.t('mcpPrompt.gdbStarting')
          : this.t('mcpPrompt.gdbNotReady');
    let target = this.t('mcpPrompt.targetDisconnected');
    if (state.targetMode === 'coredump') {
      target = state.targetAttached
        ? this.t('mcpPrompt.targetSnapshot')
        : this.t('mcpPrompt.targetCoredumpDisconnected');
    }

    const lines = [this.t('mcpPrompt.intro'), ''];
    if (info.mcpUrl) {
      lines.push(this.t('mcpPrompt.endpoint', { url: info.mcpUrl }));
    }
    lines.push(
      this.t('mcpPrompt.sessionId', { id: info.sessionId }),
      '',
      this.t('mcpPrompt.stateHeader'),
      this.t('mcpPrompt.stateElf', { value: program }),
      this.t('mcpPrompt.stateCoredump', { value: coredump }),
      this.t('mcpPrompt.stateScript', { value: script }),
      this.t('mcpPrompt.stateGdb', { value: gdb }),
      this.t('mcpPrompt.stateTarget', { value: target }),
      '',
      this.t('mcpPrompt.firstSteps'),
      this.t('mcpPrompt.step1', { id: info.sessionId }),
      this.t('mcpPrompt.step2', { id: info.sessionId }),
      this.t('mcpPrompt.step3'),
      this.t('mcpPrompt.step4'),
      '',
      this.t('mcpPrompt.closing'),
    );
    return lines.join('\n');
  }

  renderMcpPrompt() {
    const field = $('mcp-prompt');
    if (!field) {
      return;
    }
    const prompt = this.buildMcpPrompt();
    if (field.value !== prompt) {
      field.value = prompt;
    }
    const copy = $('mcp-copy-prompt');
    if (copy) {
      copy.disabled = !prompt;
    }
  }

  async writeClipboardText(value, focusTarget = document.activeElement) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        return true;
      }
    } catch {
      // Fall back to execCommand in insecure contexts or when permission is
      // denied.
    }
    const textarea = document.createElement('textarea');
    textarea.value = value;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.append(textarea);
    textarea.select();
    let copied = false;
    try {
      copied = document.execCommand('copy');
    } catch {
      copied = false;
    }
    textarea.remove();
    if (focusTarget?.isConnected && document.activeElement !== focusTarget) {
      focusTarget.focus?.({ preventScroll: true });
    }
    return copied;
  }

  async copyText(value, label) {
    if (!value) {
      return;
    }
    const copied = await this.writeClipboardText(value);
    if (!copied) {
      this.showToast(this.t('error.copyFailed'), 'error');
      return;
    }
    this.showToast(this.t('toast.copied', { label }), 'success');
  }

  submitConsole() {
    const input = $('console-input');
    const command = input.value.trim();
    if (!command) {
      return;
    }
    input.value = '';
    this.hideCompletion();
    this.addHistory(command);
    this.runConsoleCommand(command).catch((error) => {
      this.showToast(error.message, 'error');
    });
  }

  addHistory(command) {
    if (this.history[this.history.length - 1] !== command) {
      this.history.push(command);
      if (this.history.length > 300) {
        this.history.shift();
      }
    }
    this.historyIndex = this.history.length;
    this.savedInput = '';
  }

  navigateHistory(direction) {
    if (!this.history.length) {
      return;
    }
    if (this.historyIndex === this.history.length) {
      this.savedInput = $('console-input').value;
    }
    let next = this.historyIndex + direction;
    if (next < 0) next = 0;
    if (next > this.history.length) next = this.history.length;
    if (next === this.historyIndex) {
      return;
    }
    this.historyIndex = next;
    const input = $('console-input');
    input.value =
      next === this.history.length ? this.savedInput : this.history[next];
    input.setSelectionRange(input.value.length, input.value.length);
  }

  handleConsoleKeyDown(event) {
    if (this.handleConsoleCopyShortcut(event)) {
      return;
    }
    this.clearConsoleSelectionForKey(event);
    const context = this.completionContext;
    if (event.key === 'Tab') {
      event.preventDefault();
      if (context?.shown) {
        this.cycleCompletion(event.shiftKey ? -1 : 1);
      } else {
        this.requestCompletion().catch(() => {});
      }
      return;
    }
    if (event.key === 'Escape') {
      if (context?.shown) {
        event.preventDefault();
        this.hideCompletion();
      }
      return;
    }
    if (context?.shown) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        this.cycleCompletion(event.key === 'ArrowDown' ? 1 : -1);
        return;
      }
      if (event.key === 'Enter' && context.selected >= 0) {
        event.preventDefault();
        this.acceptCompletion(context.selected);
        return;
      }
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      this.submitConsole();
      return;
    }
    if (context?.shown && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      this.hideCompletion();
    }
    if (!context?.shown && this.canRunConsole()) {
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        this.navigateHistory(-1);
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        this.navigateHistory(1);
      }
    }
  }

  async requestCompletion() {
    if (!this.canRunConsole() || !this.session) {
      return;
    }
    const input = $('console-input');
    const requestId = ++this.completionRequestId;
    const requestValue = input.value;
    const cursor = input.selectionStart ?? requestValue.length;
    const before = requestValue.slice(0, cursor);
    const after = requestValue.slice(cursor);
    const session = this.session;
    const gen = this.generation;
    let result;
    try {
      result = await session.command(miCompleteCommand(before));
    } catch {
      return;
    }
    if (
      requestId !== this.completionRequestId ||
      gen !== this.generation ||
      this.session !== session ||
      input.value !== requestValue
    ) {
      return;
    }
    const matches = (result.data?.matches || []).filter(
      (value) => typeof value === 'string' && value.length > 0,
    );
    const reduced = [...new Set(matches)];
    if (!reduced.length) {
      this.hideCompletion();
      return;
    }
    if (reduced.length === 1) {
      this.applyCompletionText(reduced[0], after);
      return;
    }
    const common = longestCommonPrefix(reduced);
    if (
      common.length > before.length &&
      common.startsWith(before)
    ) {
      this.applyCompletionText(common, after);
      return;
    }
    this.showCompletion(reduced, before, after, requestValue);
  }

  applyCompletionText(replacement, after) {
    const input = $('console-input');
    input.value = replacement + after;
    const cursor = replacement.length;
    input.setSelectionRange(cursor, cursor);
    this.hideCompletion();
    input.focus();
  }

  showCompletion(matches, before, after, requestValue) {
    const popover = $('completion-popover');
    this.completionContext = {
      matches,
      before,
      after,
      requestValue,
      selected: -1,
      shown: true,
    };
    this.renderCompletionPopover();
    popover.hidden = false;
  }

  renderCompletionPopover() {
    const popover = $('completion-popover');
    const context = this.completionContext;
    if (!context) {
      return;
    }
    popover.replaceChildren();
    context.matches.forEach((match, index) => {
      const item = element('button', 'completion-item', match);
      item.type = 'button';
      if (index === context.selected) {
        item.classList.add('selected');
      }
      item.addEventListener('mousedown', (event) => {
        event.preventDefault();
        this.acceptCompletion(index);
      });
      popover.append(item);
    });
  }

  cycleCompletion(direction) {
    const context = this.completionContext;
    if (!context?.shown) {
      return;
    }
    const count = context.matches.length;
    if (!count) {
      this.hideCompletion();
      return;
    }
    context.selected =
      context.selected < 0
        ? direction > 0
          ? 0
          : count - 1
        : (context.selected + direction + count) % count;
    this.renderCompletionPopover();
    const selected = $('completion-popover').querySelector('.selected');
    selected?.scrollIntoView({ block: 'nearest' });
  }

  acceptCompletion(index) {
    const context = this.completionContext;
    if (!context?.shown) {
      return;
    }
    const input = $('console-input');
    if (input.value !== context.requestValue) {
      this.hideCompletion();
      return;
    }
    const match = context.matches[index];
    if (!match) {
      return;
    }
    this.applyCompletionText(match, context.after);
  }

  hideCompletion() {
    this.completionRequestId += 1;
    this.completionContext = null;
    const popover = $('completion-popover');
    if (popover) {
      popover.hidden = true;
      popover.replaceChildren();
    }
  }

  async queryCompletions(prefix) {
    if (
      !this.session?.ready ||
      this.isRunning() ||
      this.setupPending > 0 ||
      this.targetOperationInProgress
    ) {
      return [];
    }
    const result = await this.session.command(miCompleteCommand(prefix));
    return (result.data?.matches || []).filter(
      (value) => typeof value === 'string' && value.length,
    );
  }

  // -------------------------------------------------------------------------
  // API / state

  getState() {
    return {
      generation: this.generation,
      starting: this.starting,
      gdbReady: Boolean(this.session?.ready),
      gdbExited: this.exited,
      gdbFailed: this.gdbFailed,
      running: this.isRunning(),
      targetMode: this.targetMode,
      targetAttached: this.targetAttached,
      targetOperationInProgress: this.targetOperationInProgress,
      setupPending: this.setupPending,
      program: this.program?.name ?? null,
      programLoaded: Boolean(
        this.program && this.programLoaded === this.program,
      ),
      script: this.script
        ? {
            name: this.script.name,
            path: this.script.path,
            kind: this.script.kind,
            id: this.script.id,
          }
        : null,
      coredump: this.coredump
        ? {
            name: this.coredump.name,
            blocks: this.coredump.parsed.count,
            selectedIndex: this.coredump.parsed.selectedIndex,
            sections: this.coredump.parsed.selected.sectionCount,
            warnings: this.coredump.parsed.selected.warnings.length,
          }
        : null,
      consoleEnabled: this.canRunConsole(),
      inputValue: $('console-input').value,
      completionVisible: Boolean(this.completionContext?.shown),
    };
  }

  exposeApi() {
    const app = this;
    window.webgdb = {
      loadProgram(file) {
        return app.loadProgramFile(file);
      },
      loadCoredump(source) {
        return app.loadCoredumpFile(source);
      },
      clearCoredump() {
        return app.clearCoredump();
      },
      loadScript(source) {
        return app.loadScriptFile(source);
      },
      clearScript() {
        return app.clearScript();
      },
      restart() {
        return app.restartGdb();
      },
      run(command) {
        return app.runConsoleCommand(command);
      },
      queryCompletions(prefix) {
        return app.queryCompletions(prefix);
      },
      consoleText() {
        return app.consoleText();
      },
      get state() {
        return app.getState();
      },
      get mcp() {
        return { ...app.bridgeInfo };
      },
      toggleMcp() {
        return app.toggleBridge();
      },
    };
  }
}

const app = new DebuggerApp();
app.exposeApi();
