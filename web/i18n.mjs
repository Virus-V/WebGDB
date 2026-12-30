// Interface translations for the debugger page.
//
// The page defaults to Chinese on Chinese systems and English everywhere else.
// A user choice is persisted in localStorage and takes precedence afterwards.

export const LANGUAGE_STORAGE_KEY = 'webgdb.language.v1';

const MESSAGES = {
  zh: {
    'app.title': 'WebGDB - Bouffalo Lab 在线 coredump 分析',
    'nav.filesTargets': '文件和目标',
    'header.selectElf': '选择 ELF',
    'header.selectCoredump': '选择 coredump 日志',
    'header.clearCoredump': '清除 coredump',
    'header.scriptManagerTitle': '内置脚本、自定义脚本和拖放 source',
    'header.scripts': 'GDB 脚本',
    'header.mcpSessionTitle': '查看 MCP debug session UUID 和 HTTPS 端点',
    'header.mcpSession': 'MCP 会话',
    'header.mcpConnectTitle':
      '允许后才创建 UUID 并连接 MCP 转发 WebSocket；Agent 操作期间不要关闭窗口',
    'header.allowAgent': '允许 Agent 连接',
    'header.restartGdb': '重启 GDB',
    'header.languageSwitch': '切换界面语言',
    'console.ariaLabel': 'GDB 控制台',
    'console.title': 'GDB 控制台',
    'console.program': '程序',
    'console.notLoaded': '未加载',
    'console.coredumpBlock': 'Coredump 块',
    'console.selectBlockAria': '选择 coredump 块',
    'console.gdbNotStarted': 'GDB 未启动',
    'console.mcpNotConnected': 'MCP 未连接',
    'console.clear': '清空',
    'console.inputPlaceholder': '加载 ELF 后输入 GDB 命令，Tab 补全',
    'keepalive.strong': 'Agent 操作期间不要关闭此浏览器窗口。',
    'keepalive.span':
      '关闭页面或断线会结束当前 debug session，UUID 将失效。',
    'footer.agentDocs': 'Agent 文档 (llm.txt)',
    'common.close': '关闭',
    'script.title': 'GDB 脚本',
    'script.description':
      '选择内置脚本，或拖入自己的 .gdb 文件；加载后会自动 source。',
    'script.dropStrong': '拖入 .gdb 脚本',
    'script.dropSpan': '松开后自动加入“我的脚本”并 source',
    'script.chooseFile': '选择文件',
    'script.builtin': '内置脚本',
    'script.mine': '我的脚本',
    'script.clearCurrent': '清除当前脚本',
    'script.footerHint':
      '加载脚本不会重启 GDB；切换脚本时，之前已定义的命令会保留在当前 GDB 会话中。',
    'mcp.title': 'MCP 调试会话',
    'mcp.description':
      '把会话 UUID 交给本地 agent，让它通过 HTTPS MCP 驱动这个页面的 GDB。',
    'mcp.warning':
      'Agent 操作期间不要关闭此浏览器窗口；关闭页面或断线会结束当前 debug session，UUID 将失效。',
    'mcp.notConnected': '未连接',
    'mcp.uuidLabel': 'Debug session UUID（作为 session_id）',
    'mcp.uuidPlaceholder': '连接后生成',
    'mcp.copy': '复制',
    'mcp.endpointLabel': 'MCP 端点（HTTPS，Streamable HTTP）',
    'mcp.endpointPlaceholder': '未启用',
    'mcp.promptLabel': '给大模型的 Prompt（自动生成）',
    'mcp.promptPlaceholder': '点击“允许 Agent 连接”后自动生成',
    'mcp.copyPrompt': '复制 Prompt',
    'mcp.hintHtml':
      '只有点击“允许 Agent 连接”后才会创建 UUID 并建立到服务器的 WebSocket；把上面的 UUID 复制给本地 agent，作为 debugger_session_info / debugger_command 的 session_id。MCP 不提供会话列表，agent 只能使用你提供的这个 UUID。浏览器中的 ELF/coredump 就是被调试环境；加载完成后页面需要保持打开，关闭页面或断线会失效并生成新的 UUID。也可以直接复制上面的 Prompt，它会要求 agent 先执行 <code>help user-defined</code> 查看当前可用的 helper 函数。',
    'status.notStarted': '未启动',
    'status.error': '错误',
    'status.exited': '已退出',
    'status.starting': '启动中',
    'status.connecting': '连接中',
    'status.loading': '加载中',
    'status.waitingElf': '等待 ELF',
    'status.snapshot': '快照',
    'status.running': '运行中',
    'status.waitingConnection': '等待连接',
    'status.ready': '就绪',
    'gdbStatus.starting': 'GDB 启动中',
    'gdbStatus.error': 'GDB 错误',
    'gdbStatus.exited': 'GDB 已退出',
    'gdbStatus.ready': 'GDB 就绪',
    'gdbStatus.notStarted': 'GDB 未启动',
    'block.label': '第 {n} 块',
    'block.noMemory': '无有效内存',
    'block.sections': ({ n }) => `${n} 段`,
    'block.pickerTitle': '共 {count} 个 coredump 块，当前使用第 {selected} 个',
    'block.noValidMemoryToast': '所选 coredump 块没有有效内存',
    'block.selectedToast': '已选择第 {n} 个 coredump 块',
    'block.switchedConsole': ({ n, sections, size }) =>
      `切换 coredump 块：第 ${n} 个（${sections} 个有效内存段，${size}）`,
    'placeholder.gdbStarting': 'GDB 启动中…',
    'placeholder.gdbError': 'GDB 发生错误，点击“重启 GDB”重试',
    'placeholder.gdbExited': 'GDB 已退出，点击“重启 GDB”重新开始',
    'placeholder.running': '目标运行中…',
    'placeholder.connectingTarget': '正在连接目标…',
    'placeholder.loadingFiles': '正在加载文件…',
    'placeholder.coredumpSnapshot': 'coredump 快照：输入 GDB 命令查看寄存器和内存',
    'placeholder.gdbNotStarted': 'GDB 未启动，点击“重启 GDB”',
    'placeholder.console': '输入 GDB 命令，Tab 补全',
    'script.loadingList': '正在加载内置脚本…',
    'script.noneBuiltin': '暂无内置脚本',
    'script.noneUser': '还没有自定义脚本；拖入 .gdb 文件会自动加入并 source。',
    'script.loadedBadge': '已加载',
    'script.builtinFallback': '内置 GDB 脚本',
    'script.userFallback': '自定义脚本',
    'script.reload': '重新加载',
    'script.load': '加载',
    'script.delete': '删除',
    'script.removeTitle': '从脚本库移除 {name}',
    'script.manifestFailed': '加载内置脚本列表失败：{error}',
    'script.loadedToast': '已加载 GDB 脚本：{name}',
    'script.loadFailed': '加载 GDB 脚本失败：{error}',
    'script.removedToast': '已从脚本库移除',
    'script.readFailed': 'GDB 脚本读取失败：{error}',
    'script.clearedToast':
      '已清除 GDB 脚本；当前会话中已定义的命令会在重启 GDB 后移除',
    'coredump.parseFailed': 'coredump 解析失败：{error}',
    'coredump.noValidSections': 'no valid BFLB coredump memory sections found',
    'coredump.parsedSelectElf': 'coredump 已解析，请选择 ELF',
    'coredump.unsupportedInput': '不支持的 coredump 输入',
    'script.unsupportedInput': '不支持的 GDB 脚本输入',
    'console.startingGdb': '启动 GDB',
    'console.gdbStarted': 'GDB 已启动',
    'console.gdbExited': 'GDB 已退出',
    'console.loadElf': '加载 ELF：{name}',
    'console.loadScript': '加载 GDB 脚本：{name}',
    'console.loadScriptFailed': '加载 GDB 脚本失败：{error}',
    'console.autoConnectCoredump': '自动连接 coredump：target remote /dev/coredump',
    'error.copyFailed': '复制失败，请手动选择文本',
    'error.mcpConnectFailed': 'MCP 连接失败',
    'error.gdbNotReady': 'GDB 尚未就绪，请点击“重启 GDB”',
    'error.gdbNotStarted': 'GDB 尚未启动',
    'error.writeFile': '无法写入 GDB 文件',
    'error.detachFailed': '断开当前目标失败：{error}',
    'error.targetRunningChange': '目标正在运行，请先停止后再更换文件',
    'error.loadElfFailed': '加载 ELF 失败：{error}',
    'error.loadElfFailedToast': '加载 ELF 失败',
    'error.loadScriptFailedToast': '加载 GDB 脚本失败',
    'error.createCoredumpTarget': '无法创建 coredump 目标：{error}',
    'error.createCoredumpTargetToast': '无法创建 coredump 目标',
    'error.connectCoredumpFailed': '连接 coredump 目标失败：{error}',
    'error.connectCoredumpFailedToast': '连接 coredump 目标失败',
    'error.gdbError': 'GDB 错误：{error}',
    'error.gdbErrorToast': 'GDB 发生错误，请查看控制台',
    'error.sessionUnavailable': 'GDB 会话当前不可用',
    'error.gdbStartFailed': 'GDB 启动失败，无法执行命令',
    'error.gdbExited': 'GDB 已退出，无法执行命令',
    'error.targetRunningCommand': '目标正在运行，无法执行新的 GDB 命令',
    'error.gdbBusy': 'GDB 仍在启动或加载 ELF/coredump',
    'error.emptyCommand': 'command 不能为空',
    'error.multilineCommand': '每次只能发送一条 GDB 命令（命令不能包含换行）',
    'error.commandTimeout': 'GDB 命令在 {seconds} 秒内没有完成',
    'error.websocketUnsupported': '当前浏览器不支持 WebSocket',
    'error.bridgeUnavailable': '当前服务器未提供 MCP 会话接口',
    'error.worker': 'GDB worker 错误',
    'error.sessionRestarted': 'GDB 会话已重启',
    'error.websocketInvalidUrl': 'WebSocket 地址无效',
    'error.websocketConnectFailed': 'WebSocket 连接失败',
    'error.websocketInvalidMessage': '服务器消息不是合法 JSON',
    'error.websocketProtocolMismatch': ({ server, page }) =>
      `会话协议不兼容：服务器 ${server}，页面 ${page}`,
    'error.websocketSendFailed': '发送失败',
    'bridge.connected': '已连接',
    'bridge.connecting': '连接中',
    'bridge.handshake': '握手',
    'bridge.error': '错误',
    'bridge.disconnected': '已断开',
    'bridge.notConnected': '未连接',
    'bridge.disconnectAgent': '断开 Agent 连接',
    'bridge.connectingEllipsis': '连接中…',
    'bridge.pill': ({ status }) => `MCP ${status}`,
    'copy.sessionUuid': '会话 UUID ',
    'copy.mcpUrl': 'MCP 端点',
    'copy.prompt': 'Prompt ',
    'toast.copied': ({ label }) => `${label}已复制`,
    'mcpPrompt.noProgram': '未加载',
    'mcpPrompt.programLoaded': '{name}（已加载）',
    'mcpPrompt.programSelected': '{name}（已选择，尚未加载到 GDB）',
    'mcpPrompt.coredump': ({ name, blocks, selected, sections }) =>
      `${name}（${blocks} 个块，当前第 ${selected} 块，${sections} 个有效内存段）`,
    'mcpPrompt.noScript': '无',
    'mcpPrompt.gdbExited': '已退出',
    'mcpPrompt.gdbReady': '已就绪',
    'mcpPrompt.gdbStarting': '启动中',
    'mcpPrompt.gdbNotReady': '未就绪',
    'mcpPrompt.targetDisconnected': '未连接',
    'mcpPrompt.targetSnapshot': 'coredump 静态快照',
    'mcpPrompt.targetCoredumpDisconnected': 'coredump（未连接）',
    'mcpPrompt.intro': '请使用 webgdb 的 MCP 工具调试我在浏览器里打开的 GDB 会话。',
    'mcpPrompt.endpoint': 'MCP 端点：{url}',
    'mcpPrompt.sessionId': 'session_id：{id}',
    'mcpPrompt.stateHeader': '当前页面状态：',
    'mcpPrompt.stateElf': '- ELF：{value}',
    'mcpPrompt.stateCoredump': '- coredump：{value}',
    'mcpPrompt.stateScript': '- GDB 脚本：{value}',
    'mcpPrompt.stateGdb': '- GDB 状态：{value}',
    'mcpPrompt.stateTarget': '- 目标：{value}',
    'mcpPrompt.firstSteps': '请先执行：',
    'mcpPrompt.step1': ({ id }) =>
      `1. 调用 debugger_session_info(session_id="${id}")，确认会话已连接，并核对已加载的 ELF/coredump。`,
    'mcpPrompt.step2': ({ id }) =>
      `2. 调用 debugger_command(session_id="${id}", command="help user-defined")，查看当前注册了哪些自定义 helper 命令；后面的调试优先使用这些 helper。`,
    'mcpPrompt.step3':
      '3. 每次只用 debugger_command 发送一条 GDB 命令（不能包含换行），例如 bt、info registers、x/16wx $sp、disassemble；如果目标是 coredump 静态快照，run/continue/step 通常不可用。',
    'mcpPrompt.step4':
      '4. 始终使用上面的 session_id，不要猜测或枚举其他会话；如果会话未连接或还没有加载 ELF/coredump，请先告诉我。',
    'mcpPrompt.closing':
      '完成上述步骤后，先告诉我当前可用的 helper 命令，然后开始分析我接下来提供的调试问题。',
  },
  en: {
    'app.title': 'WebGDB - Bouffalo Lab online coredump analysis',
    'nav.filesTargets': 'Files and target',
    'header.selectElf': 'Select ELF',
    'header.selectCoredump': 'Select coredump log',
    'header.clearCoredump': 'Clear coredump',
    'header.scriptManagerTitle':
      'Built-in scripts, custom scripts, and drag-and-drop source',
    'header.scripts': 'GDB scripts',
    'header.mcpSessionTitle': 'View the MCP debug session UUID and HTTPS endpoint',
    'header.mcpSession': 'MCP session',
    'header.mcpConnectTitle':
      'Creates the UUID and connects the MCP relay WebSocket only after you allow it; do not close this window while the agent works',
    'header.allowAgent': 'Allow agent connection',
    'header.restartGdb': 'Restart GDB',
    'header.languageSwitch': 'Switch interface language',
    'console.ariaLabel': 'GDB console',
    'console.title': 'GDB console',
    'console.program': 'Program',
    'console.notLoaded': 'Not loaded',
    'console.coredumpBlock': 'Coredump block',
    'console.selectBlockAria': 'Select coredump block',
    'console.gdbNotStarted': 'GDB not started',
    'console.mcpNotConnected': 'MCP not connected',
    'console.clear': 'Clear',
    'console.inputPlaceholder': 'Load an ELF, then enter GDB commands (Tab completes)',
    'keepalive.strong': 'Do not close this browser window while the agent is working.',
    'keepalive.span':
      'Closing the page or losing the connection ends the current debug session and invalidates the UUID.',
    'footer.agentDocs': 'Agent guide (llm.txt)',
    'common.close': 'Close',
    'script.title': 'GDB scripts',
    'script.description':
      'Choose a built-in script or drop your own .gdb file; it is sourced automatically after loading.',
    'script.dropStrong': 'Drop a .gdb script',
    'script.dropSpan': 'Release to add it to “My scripts” and source it',
    'script.chooseFile': 'Choose file',
    'script.builtin': 'Built-in scripts',
    'script.mine': 'My scripts',
    'script.clearCurrent': 'Clear current script',
    'script.footerHint':
      'Loading a script does not restart GDB; commands defined by a previous script stay available in the current GDB session.',
    'mcp.title': 'MCP debug session',
    'mcp.description':
      'Give the session UUID to a local agent so it can drive this page’s GDB through HTTPS MCP.',
    'mcp.warning':
      'Do not close this browser window while the agent is working; closing the page or losing the connection ends the current debug session and invalidates the UUID.',
    'mcp.notConnected': 'Not connected',
    'mcp.uuidLabel': 'Debug session UUID (used as session_id)',
    'mcp.uuidPlaceholder': 'Generated after connecting',
    'mcp.copy': 'Copy',
    'mcp.endpointLabel': 'MCP endpoint (HTTPS, Streamable HTTP)',
    'mcp.endpointPlaceholder': 'Not enabled',
    'mcp.promptLabel': 'Prompt for the LLM (generated automatically)',
    'mcp.promptPlaceholder': 'Generated after you click “Allow agent connection”',
    'mcp.copyPrompt': 'Copy prompt',
    'mcp.hintHtml':
      'The UUID is created and the WebSocket to the server is established only after you click “Allow agent connection”. Copy the UUID above to your local agent and use it as the session_id for debugger_session_info / debugger_command. MCP does not provide session discovery, so the agent can use only the UUID you provide. The ELF/coredump loaded in the browser is the debug environment; keep the page open after loading, because closing the page or losing the connection invalidates the UUID and generates a new one. You can also copy the prompt above, which asks the agent to run <code>help user-defined</code> first to see the available helper functions.',
    'status.notStarted': 'Not started',
    'status.error': 'Error',
    'status.exited': 'Exited',
    'status.starting': 'Starting',
    'status.connecting': 'Connecting',
    'status.loading': 'Loading',
    'status.waitingElf': 'Waiting for ELF',
    'status.snapshot': 'Snapshot',
    'status.running': 'Running',
    'status.waitingConnection': 'Waiting to connect',
    'status.ready': 'Ready',
    'gdbStatus.starting': 'GDB starting',
    'gdbStatus.error': 'GDB error',
    'gdbStatus.exited': 'GDB exited',
    'gdbStatus.ready': 'GDB ready',
    'gdbStatus.notStarted': 'GDB not started',
    'block.label': 'Block {n}',
    'block.noMemory': 'No valid memory',
    'block.sections': ({ n }) => `${n} section${n === 1 ? '' : 's'}`,
    'block.pickerTitle': '{count} coredump blocks; using block {selected}',
    'block.noValidMemoryToast': 'The selected coredump block has no valid memory',
    'block.selectedToast': 'Selected coredump block {n}',
    'block.switchedConsole': ({ n, sections, size }) =>
      `Switched coredump block: block ${n} (${sections} valid memory section${
        sections === 1 ? '' : 's'
      }, ${size})`,
    'placeholder.gdbStarting': 'Starting GDB…',
    'placeholder.gdbError': 'GDB failed; click “Restart GDB” to retry',
    'placeholder.gdbExited': 'GDB exited; click “Restart GDB” to start again',
    'placeholder.running': 'Target running…',
    'placeholder.connectingTarget': 'Connecting to target…',
    'placeholder.loadingFiles': 'Loading files…',
    'placeholder.coredumpSnapshot':
      'Coredump snapshot: enter GDB commands to inspect registers and memory',
    'placeholder.gdbNotStarted': 'GDB not started; click “Restart GDB”',
    'placeholder.console': 'Enter a GDB command (Tab completes)',
    'script.loadingList': 'Loading built-in scripts…',
    'script.noneBuiltin': 'No built-in scripts',
    'script.noneUser':
      'No custom scripts yet; drop a .gdb file to add and source it automatically.',
    'script.loadedBadge': 'Loaded',
    'script.builtinFallback': 'Built-in GDB script',
    'script.userFallback': 'Custom script',
    'script.reload': 'Reload',
    'script.load': 'Load',
    'script.delete': 'Delete',
    'script.removeTitle': 'Remove {name} from the script library',
    'script.manifestFailed': 'Failed to load the built-in script list: {error}',
    'script.loadedToast': 'Loaded GDB script: {name}',
    'script.loadFailed': 'Failed to load GDB script: {error}',
    'script.removedToast': 'Removed from the script library',
    'script.readFailed': 'Failed to read GDB script: {error}',
    'script.clearedToast':
      'Cleared GDB script; commands already defined in this session remain until GDB restarts',
    'coredump.parseFailed': 'Failed to parse coredump: {error}',
    'coredump.noValidSections': 'No valid BFLB coredump memory sections found',
    'coredump.parsedSelectElf': 'Coredump parsed; select an ELF',
    'coredump.unsupportedInput': 'Unsupported coredump input',
    'script.unsupportedInput': 'Unsupported GDB script input',
    'console.startingGdb': 'Starting GDB',
    'console.gdbStarted': 'GDB started',
    'console.gdbExited': 'GDB exited',
    'console.loadElf': 'Loading ELF: {name}',
    'console.loadScript': 'Loading GDB script: {name}',
    'console.loadScriptFailed': 'Failed to load GDB script: {error}',
    'console.autoConnectCoredump':
      'Auto-connecting coredump: target remote /dev/coredump',
    'error.copyFailed': 'Copy failed; select the text manually',
    'error.mcpConnectFailed': 'MCP connection failed',
    'error.gdbNotReady': 'GDB is not ready; click “Restart GDB”',
    'error.gdbNotStarted': 'GDB has not started',
    'error.writeFile': 'Failed to write the GDB file',
    'error.detachFailed': 'Failed to detach from the current target: {error}',
    'error.targetRunningChange':
      'The target is running; stop it before changing files',
    'error.loadElfFailed': 'Failed to load ELF: {error}',
    'error.loadElfFailedToast': 'Failed to load ELF',
    'error.loadScriptFailedToast': 'Failed to load GDB script',
    'error.createCoredumpTarget': 'Failed to create coredump target: {error}',
    'error.createCoredumpTargetToast': 'Failed to create coredump target',
    'error.connectCoredumpFailed':
      'Failed to connect to the coredump target: {error}',
    'error.connectCoredumpFailedToast':
      'Failed to connect to the coredump target',
    'error.gdbError': 'GDB error: {error}',
    'error.gdbErrorToast': 'GDB failed; check the console',
    'error.sessionUnavailable': 'The GDB session is currently unavailable',
    'error.gdbStartFailed': 'GDB failed to start and cannot run commands',
    'error.gdbExited': 'GDB has exited and cannot run commands',
    'error.targetRunningCommand':
      'The target is running; cannot run a new GDB command',
    'error.gdbBusy': 'GDB is still starting or loading the ELF/coredump',
    'error.emptyCommand': 'command must not be empty',
    'error.multilineCommand':
      'Send exactly one GDB command at a time (no line breaks)',
    'error.commandTimeout':
      'The GDB command did not finish within {seconds} seconds',
    'error.websocketUnsupported': 'This browser does not support WebSocket',
    'error.bridgeUnavailable':
      'This server does not provide the MCP session endpoint',
    'error.worker': 'GDB worker error',
    'error.sessionRestarted': 'GDB session restarted',
    'error.websocketInvalidUrl': 'Invalid WebSocket URL',
    'error.websocketConnectFailed': 'WebSocket connection failed',
    'error.websocketInvalidMessage': 'Server message is not valid JSON',
    'error.websocketProtocolMismatch': ({ server, page }) =>
      `Session protocol mismatch: server ${server}, page ${page}`,
    'error.websocketSendFailed': 'Send failed',
    'bridge.connected': 'Connected',
    'bridge.connecting': 'Connecting',
    'bridge.handshake': 'Handshaking',
    'bridge.error': 'Error',
    'bridge.disconnected': 'Disconnected',
    'bridge.notConnected': 'Not connected',
    'bridge.disconnectAgent': 'Disconnect agent',
    'bridge.connectingEllipsis': 'Connecting…',
    'bridge.pill': ({ status }) =>
      `MCP ${status.charAt(0).toLowerCase()}${status.slice(1)}`,
    'copy.sessionUuid': 'Session UUID ',
    'copy.mcpUrl': 'MCP endpoint',
    'copy.prompt': 'Prompt ',
    'toast.copied': ({ label }) => `${label.trim()} copied`,
    'mcpPrompt.noProgram': 'Not loaded',
    'mcpPrompt.programLoaded': '{name} (loaded)',
    'mcpPrompt.programSelected': '{name} (selected, not yet loaded into GDB)',
    'mcpPrompt.coredump': ({ name, blocks, selected, sections }) =>
      `${name} (${blocks} blocks, currently block ${selected}, ${sections} valid memory section${
        sections === 1 ? '' : 's'
      })`,
    'mcpPrompt.noScript': 'None',
    'mcpPrompt.gdbExited': 'Exited',
    'mcpPrompt.gdbReady': 'Ready',
    'mcpPrompt.gdbStarting': 'Starting',
    'mcpPrompt.gdbNotReady': 'Not ready',
    'mcpPrompt.targetDisconnected': 'Not connected',
    'mcpPrompt.targetSnapshot': 'coredump static snapshot',
    'mcpPrompt.targetCoredumpDisconnected': 'coredump (not connected)',
    'mcpPrompt.intro':
      'Please use the webgdb MCP tools to debug the GDB session I have open in my browser.',
    'mcpPrompt.endpoint': 'MCP endpoint: {url}',
    'mcpPrompt.sessionId': 'session_id: {id}',
    'mcpPrompt.stateHeader': 'Current page state:',
    'mcpPrompt.stateElf': '- ELF: {value}',
    'mcpPrompt.stateCoredump': '- coredump: {value}',
    'mcpPrompt.stateScript': '- GDB script: {value}',
    'mcpPrompt.stateGdb': '- GDB status: {value}',
    'mcpPrompt.stateTarget': '- Target: {value}',
    'mcpPrompt.firstSteps': 'Please do the following first:',
    'mcpPrompt.step1': ({ id }) =>
      `1. Call debugger_session_info(session_id="${id}") to verify the session is connected and check the loaded ELF/coredump.`,
    'mcpPrompt.step2': ({ id }) =>
      `2. Call debugger_command(session_id="${id}", command="help user-defined") to list the registered helper commands; prefer these helpers in later debugging.`,
    'mcpPrompt.step3':
      '3. Use debugger_command to send one GDB command at a time (no line breaks), for example bt, info registers, x/16wx $sp, or disassemble; if the target is a coredump static snapshot, run/continue/step are usually unavailable.',
    'mcpPrompt.step4':
      '4. Always use the session_id above and never guess or enumerate other sessions; if the session is not connected or the ELF/coredump is not loaded yet, tell me first.',
    'mcpPrompt.closing':
      'After completing the steps above, tell me the available helper commands first, then analyze the debugging question I provide next.',
  },
};

export function normalizeLanguage(value) {
  return /^zh(?:-|$)/i.test(String(value || '')) ? 'zh' : 'en';
}

function primaryBrowserLanguage() {
  const languages =
    Array.isArray(navigator.languages) && navigator.languages.length
      ? navigator.languages
      : [navigator.language || ''];
  return (
    languages.find((value) => typeof value === 'string' && value.length > 0) ||
    ''
  );
}

export function detectLanguage() {
  try {
    const stored = localStorage.getItem(LANGUAGE_STORAGE_KEY);
    if (stored === 'zh' || stored === 'en') {
      return stored;
    }
  } catch {
    // Storage may be unavailable in sandboxed contexts.
  }
  return normalizeLanguage(primaryBrowserLanguage());
}

export function saveLanguage(language) {
  try {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, normalizeLanguage(language));
  } catch {
    // Keep the selected language in memory if storage is unavailable.
  }
}

export function translate(language, key, params = {}) {
  const locale = language === 'zh' ? 'zh' : 'en';
  const messages = MESSAGES[locale];
  const message = messages[key] ?? MESSAGES.en[key] ?? key;
  if (typeof message === 'function') {
    return message(params);
  }
  return String(message).replace(/\{(\w+)\}/g, (match, name) =>
    Object.hasOwn(params, name) ? String(params[name]) : match,
  );
}

export function applyTranslations(root, language) {
  const t = (key) => translate(language, key);
  for (const node of root.querySelectorAll('[data-i18n]')) {
    node.textContent = t(node.dataset.i18n);
  }
  for (const node of root.querySelectorAll('[data-i18n-html]')) {
    node.innerHTML = t(node.dataset.i18nHtml);
  }
  for (const node of root.querySelectorAll('[data-i18n-title]')) {
    node.title = t(node.dataset.i18nTitle);
  }
  for (const node of root.querySelectorAll('[data-i18n-aria-label]')) {
    node.setAttribute('aria-label', t(node.dataset.i18nAriaLabel));
  }
  for (const node of root.querySelectorAll('[data-i18n-placeholder]')) {
    node.setAttribute('placeholder', t(node.dataset.i18nPlaceholder));
  }
}
