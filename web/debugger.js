import {
  MiSession,
  miCompleteCommand,
  miConsoleCommand,
  miQuote,
} from './mi-session.mjs';
import { discoverSessionBridge, SessionBridge } from './session-bridge.mjs';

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
        this.showToast('复制失败，请手动选择文本', 'error');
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
        this.showToast(error?.message || 'MCP 连接失败', 'error'),
      );
    });
    $('mcp-modal-toggle').addEventListener('click', () => {
      this.toggleBridge().catch((error) =>
        this.showToast(error?.message || 'MCP 连接失败', 'error'),
      );
    });
    $('mcp-copy-session').addEventListener('click', () => {
      this.copyText(this.bridgeInfo.sessionId, '会话 UUID ');
    });
    $('mcp-copy-url').addEventListener('click', () => {
      this.copyText(this.bridgeInfo.mcpUrl, 'MCP 端点');
    });
    $('mcp-copy-prompt').addEventListener('click', () => {
      this.copyText($('mcp-prompt').value, 'Prompt ');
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
    programName.textContent = this.program?.name || '未加载';
    programName.title = this.program?.path || '';

    let targetText = '未连接';
    let targetTitle = '';
    if (
      this.targetMode === 'coredump' ||
      (this.coredump && this.targetAttached)
    ) {
      targetText = 'coredump';
      if (this.coredump) {
        const parsed = this.coredump.parsed;
        const lines = [
          `coredump: ${this.coredump.name}`,
          `coredump 块: ${parsed.count}，使用第 ${parsed.selectedIndex + 1} 个`,
          `有效内存段: ${parsed.selected.sectionCount}`,
        ];
        const blockWarnings = parsed.selected.warnings.length;
        if (blockWarnings) {
          lines.push(`跳过 ${blockWarnings} 个校验失败段`);
        }
        targetTitle = lines.join('\n');
      }
    }
    $('target-name').textContent = targetText;
    $('target-name').title = targetTitle;

    const scriptName = $('script-name');
    if (scriptName) {
      scriptName.textContent = this.script?.name || '未加载';
      scriptName.title = this.script?.path || '';
    }

    let stateText = '未启动';
    let stateTone = 'neutral';
    if (this.gdbFailed) {
      stateText = '错误';
      stateTone = 'error';
    } else if (this.exited) {
      stateText = '已退出';
      stateTone = 'neutral';
    } else if (this.starting) {
      stateText = '启动中';
      stateTone = 'busy';
    } else if (this.targetOperationInProgress) {
      stateText = '连接中';
      stateTone = 'busy';
    } else if (this.setupPending > 0) {
      stateText = '加载中';
      stateTone = 'busy';
    } else if (!this.program && this.coredump) {
      stateText = '等待 ELF';
      stateTone = 'busy';
    } else if (this.targetMode === 'coredump' && this.targetAttached) {
      stateText = '快照';
      stateTone = 'ok';
    } else if (this.isRunning()) {
      stateText = '运行中';
      stateTone = 'running';
    } else if (this.program && this.coredump && !this.targetAttached) {
      stateText = '等待连接';
      stateTone = 'busy';
    } else if (this.session?.ready) {
      stateText = '就绪';
      stateTone = 'ready';
    }
    const consoleStatus = $('console-status');
    consoleStatus.textContent = stateText;
    consoleStatus.dataset.tone = stateTone;

    const gdbStatus = $('gdb-status');
    if (this.starting) {
      gdbStatus.textContent = 'GDB 启动中';
      gdbStatus.dataset.tone = 'busy';
    } else if (this.gdbFailed) {
      gdbStatus.textContent = 'GDB 错误';
      gdbStatus.dataset.tone = 'error';
    } else if (this.exited) {
      gdbStatus.textContent = 'GDB 已退出';
      gdbStatus.dataset.tone = 'neutral';
    } else if (this.session?.ready) {
      gdbStatus.textContent = 'GDB 就绪';
      gdbStatus.dataset.tone = 'ready';
    } else {
      gdbStatus.textContent = 'GDB 未启动';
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
        const parts = [`第 ${index + 1} 块`];
        if (block.sectionCount === 0) {
          parts.push('无有效内存');
        } else {
          parts.push(`${block.sectionCount} 段`);
          parts.push(formatByteSize(block.totalBytes));
        }
        option.textContent = parts.join(' · ');
        select.append(option);
      });
      this.coredumpBlockOptionsFor = parsed;
    }
    picker.hidden = false;
    select.value = String(parsed.selectedIndex);
    select.title = `共 ${parsed.count} 个 coredump 块，当前使用第 ${parsed.selectedIndex + 1} 个`;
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
      this.showToast('所选 coredump 块没有有效内存', 'error');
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
      `切换 coredump 块：第 ${index + 1} 个（${selected.sectionCount} 个有效内存段，${formatByteSize(selected.totalBytes)}）`,
    );
    this.updateAll();
    this.showToast(`已选择第 ${index + 1} 个 coredump 块`, 'success');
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
      input.placeholder = 'GDB 启动中…';
    } else if (this.gdbFailed) {
      input.placeholder = 'GDB 发生错误，点击“重启 GDB”重试';
    } else if (this.exited) {
      input.placeholder = 'GDB 已退出，点击“重启 GDB”重新开始';
    } else if (this.isRunning()) {
      input.placeholder = '目标运行中…';
    } else if (this.targetOperationInProgress) {
      input.placeholder = '正在连接目标…';
    } else if (this.setupPending > 0) {
      input.placeholder = '正在加载文件…';
    } else if (this.coredump && this.targetMode === 'coredump') {
      input.placeholder = 'coredump 快照：输入 GDB 命令查看寄存器和内存';
    } else if (!this.session?.ready) {
      input.placeholder = 'GDB 未启动，点击“重启 GDB”';
    } else {
      input.placeholder = '输入 GDB 命令，Tab 补全';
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
          default: entry.default === true,
          url: new URL(entry.file, SCRIPT_MANIFEST_URL).href,
        }));
    } catch (error) {
      this.builtinScripts = [];
      this.writeConsoleError(`加载内置脚本列表失败：${error.message}`);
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
      builtinList.append(element('div', 'script-empty', '正在加载内置脚本…'));
    } else if (!this.builtinScripts.length) {
      builtinList.append(element('div', 'script-empty', '暂无内置脚本'));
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
          '还没有自定义脚本；拖入 .gdb 文件会自动加入并 source。',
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
      nameLine.append(element('span', 'script-badge', '已加载'));
    }
    main.append(nameLine);
    main.append(
      element(
        'div',
        'script-row-desc',
        entry.description || (builtin ? '内置 GDB 脚本' : '自定义脚本'),
      ),
    );
    const actions = element('div', 'script-row-actions');
    const loadButton = element(
      'button',
      'btn tiny script-load',
      active ? '重新加载' : '加载',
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
        '删除',
      );
      removeButton.type = 'button';
      removeButton.title = `从脚本库移除 ${entry.name}`;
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
    this.showToast(`已加载 GDB 脚本：${script.name}`, 'success');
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
      this.writeConsoleError(`加载 GDB 脚本失败：${error.message}`);
      this.showToast(`加载 GDB 脚本失败：${error.message}`, 'error');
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
    this.showToast('已从脚本库移除', 'success');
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
      throw new Error('GDB 尚未就绪，请点击“重启 GDB”');
    }
  }

  writeGdbFile(path, bytes) {
    const worker = this.worker;
    if (!worker) {
      return Promise.reject(new Error('GDB 尚未启动'));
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
        throw new Error('unsupported coredump input');
      }
      modules = await loadCoredumpModules();
      parsed = modules.parseBflbCoredumpLog(text);
    } catch (error) {
      this.writeConsoleError(`coredump 解析失败：${error.message}`);
      this.showToast(`coredump 解析失败：${error.message}`, 'error');
      return null;
    }
    if (!parsed.blocks.some((block) => block.sectionCount > 0)) {
      const message = 'no valid BFLB coredump memory sections found';
      this.writeConsoleError(`coredump 解析失败：${message}`);
      this.showToast(`coredump 解析失败：${message}`, 'error');
      return null;
    }
    this.coredumpModules = modules;
    this.coredump = { name, parsed };
    this.updateAll();
    if (!this.program) {
      this.showToast('coredump 已解析，请选择 ELF', 'success');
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
        throw new Error('unsupported GDB script input');
      }
    } catch (error) {
      this.writeConsoleError(`GDB 脚本读取失败：${error.message}`);
      this.showToast(`GDB 脚本读取失败：${error.message}`, 'error');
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
    this.showToast('已清除 GDB 脚本；当前会话中已定义的命令会在重启 GDB 后移除', 'success');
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
        session.close(new Error('GDB session restarted'));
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
    this.rejectFileRequests(new Error('GDB session restarted'));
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

    this.writeConsoleSystem('启动 GDB');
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
        this.failGdb(new Error(event.message || 'GDB worker error'));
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
    this.writeConsoleSystem('GDB 已启动');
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
    this.writeConsoleError(`GDB 错误：${error.message}`);
    this.showToast('GDB 发生错误，请查看控制台', 'error');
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
    this.rejectFileRequests(new Error('GDB exited'));
    const session = this.session;
    this.session = null;
    if (session) {
      try {
        session.close(new Error('GDB exited'));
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
    this.writeConsoleSystem('GDB 已退出');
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
          request.reject(new Error(message.message || '无法写入 GDB 文件'));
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
          this.writeConsoleError(`断开当前目标失败：${error.message}`);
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
      throw new Error('目标正在运行，请先停止后再更换文件');
    }
    const program = this.program;
    const coredump = this.coredump;
    const script = this.script;

    if (program && this.programLoaded !== program) {
      await this.detachTarget(session);
      if (gen !== this.generation || this.session !== session) {
        return;
      }
      this.writeConsoleSystem(`加载 ELF：${program.name}`);
      try {
        await this.writeGdbFile(program.path, program.bytes);
        await session.command(
          `-file-exec-and-symbols ${miQuote(program.path)}`,
        );
        this.programLoaded = program;
      } catch (error) {
        if (gen === this.generation && this.session === session) {
          this.programLoaded = null;
          this.writeConsoleError(`加载 ELF 失败：${error.message}`);
          this.showToast('加载 ELF 失败', 'error');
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
      this.writeConsoleSystem(`加载 GDB 脚本：${script.name}`);
      try {
        await this.writeGdbFile(script.path, script.bytes);
        await session.command(miConsoleCommand(`source ${script.path}`));
        this.sourcedScript = script;
      } catch (error) {
        if (gen === this.generation && this.session === session) {
          this.sourcedScript = script;
          this.writeConsoleError(`加载 GDB 脚本失败：${error.message}`);
          this.showToast('加载 GDB 脚本失败', 'error');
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
      this.writeConsoleError(`无法创建 coredump 目标：${error.message}`);
      this.showToast('无法创建 coredump 目标', 'error');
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
    this.writeConsoleSystem('自动连接 coredump：target remote /dev/coredump');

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
        this.writeConsoleError(`连接 coredump 目标失败：${error.message}`);
        this.showToast('连接 coredump 目标失败', 'error');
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
      throw new Error('GDB 会话当前不可用');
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
        throw new Error('GDB 启动失败，无法执行命令');
      }
      if (this.exited) {
        throw new Error('GDB 已退出，无法执行命令');
      }
      if (this.canRunConsole() && this.session) {
        return;
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
    if (this.isRunning()) {
      throw new Error('目标正在运行，无法执行新的 GDB 命令');
    }
    if (this.setupPending > 0 || this.starting) {
      throw new Error('GDB 仍在启动或加载 ELF/coredump');
    }
    throw new Error('GDB 会话当前不可用');
  }

  async runAgentCommand(command, timeoutSeconds) {
    const text = String(command ?? '').trim();
    if (!text) {
      throw new Error('command 不能为空');
    }
    if (/[\r\n\x00]/.test(text)) {
      throw new Error('每次只能发送一条 GDB 命令（命令不能包含换行）');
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
          reject(new Error(`GDB 命令在 ${seconds} 秒内没有完成`));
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
      this.showToast('当前浏览器不支持 WebSocket', 'error');
      return;
    }
    this.startingBridge = true;
    try {
      const config = await this.discoverBridgeConfig();
      if (!config) {
        this.showToast('当前服务器未提供 MCP 会话接口', 'error');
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
        return '已连接';
      case 'connecting':
        return '连接中';
      case 'handshake':
        return '握手';
      case 'error':
        return '错误';
      case 'disconnected':
        return '已断开';
      case 'idle':
      case 'stopped':
      case 'disabled':
        return '未连接';
      default:
        return '未连接';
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
        connectButton.textContent = '允许 Agent 连接';
      }
      if (modalToggle) modalToggle.hidden = true;
      if (keepalive) keepalive.hidden = true;
      return;
    }
    button.hidden = false;
    pill.hidden = false;
    const active = this.bridgeActive();
    if (keepalive) keepalive.hidden = !active;
    const toggleLabel = active ? '断开 Agent 连接' : '允许 Agent 连接';
    if (connectButton) {
      connectButton.hidden = false;
      connectButton.textContent = toggleLabel;
    }
    if (modalToggle) {
      modalToggle.hidden = false;
      modalToggle.textContent = toggleLabel;
    }
    const text = `MCP ${this.bridgeStatusText()}`;
    let tone = 'neutral';
    if (info.state === 'open') {
      tone = 'ready';
    } else if (info.state === 'connecting' || info.state === 'handshake') {
      tone = 'busy';
    } else if (info.state === 'disconnected' || info.state === 'error') {
      tone = 'error';
    }
    pill.textContent = text;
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
          ? '连接中…'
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
      ? `${state.program}${state.programLoaded ? '（已加载）' : '（已选择，尚未加载到 GDB）'}`
      : '未加载';
    const coredump = state.coredump
      ? `${state.coredump.name}（${state.coredump.blocks} 个块，当前第 ${
          state.coredump.selectedIndex + 1
        } 块，${state.coredump.sections} 个有效内存段）`
      : '未加载';
    const script = state.script?.name || '无';
    const gdb = state.gdbExited
      ? '已退出'
      : state.gdbReady
        ? '已就绪'
        : state.starting
          ? '启动中'
          : '未就绪';
    let target = '未连接';
    if (state.targetMode === 'coredump') {
      target = state.targetAttached
        ? 'coredump 静态快照'
        : 'coredump（未连接）';
    }

    const lines = [
      '请使用 webgdb 的 MCP 工具调试我在浏览器里打开的 GDB 会话。',
      '',
    ];
    if (info.mcpUrl) {
      lines.push(`MCP 端点：${info.mcpUrl}`);
    }
    lines.push(
      `session_id：${info.sessionId}`,
      '',
      '当前页面状态：',
      `- ELF：${program}`,
      `- coredump：${coredump}`,
      `- GDB 脚本：${script}`,
      `- GDB 状态：${gdb}`,
      `- 目标：${target}`,
      '',
      '请先执行：',
      `1. 调用 debugger_session_info(session_id="${info.sessionId}")，确认会话已连接，并核对已加载的 ELF/coredump。`,
      `2. 调用 debugger_command(session_id="${info.sessionId}", command="help user-defined")，查看当前注册了哪些自定义 helper 命令；后面的调试优先使用这些 helper。`,
      '3. 每次只用 debugger_command 发送一条 GDB 命令（不能包含换行），例如 bt、info registers、x/16wx $sp、disassemble；如果目标是 coredump 静态快照，run/continue/step 通常不可用。',
      '4. 始终使用上面的 session_id，不要猜测或枚举其他会话；如果会话未连接或还没有加载 ELF/coredump，请先告诉我。',
      '',
      '完成上面两步后，先告诉我当前可用的 helper 命令，然后开始分析我接下来提供的调试问题。',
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
      this.showToast('复制失败，请手动选择文本', 'error');
      return;
    }
    this.showToast(`${label}已复制`, 'success');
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
