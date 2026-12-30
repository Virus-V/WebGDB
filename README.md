# WebGDB — 解决Bouffalo Coredump分析的最后一个痛点

是不是在嵌入式开发时经常遇到 Exception？我们设计了 Coredump 机制：系统跑飞时，
把整个异常现场通过串口输出，之后再配合固件 ELF 还原现场、排查问题。现在，整条
流程都打包进了浏览器——打开一个网页就能搞定，还支持接入大模型帮你 Debug。

WebGDB 把 GNU GDB 16.0.50（`--target=riscv64-unknown-elf`）用 Emscripten 编译成
wasm32，直接在浏览器里调试 RISC-V ELF、分析 BFLB 串口 `coredump.log`，并通过
HTTPS MCP 交给本地 agent 调试。

![webgdb 分析 BFLB coredump](docs/ui-coredump.png)

## 功能特性

- 浏览器内运行完整 GDB（不是把 GDB 丢进虚拟机）
- 调试器界面只有 GDB 控制台：只读 xterm 输出、命令输入框、历史记录和候选列表；
  `bt`、`break`、`disassemble`、`x/`、`info registers`、`continue` 等命令都照常
  可用
- 控制台支持 Tab 补全，可以补全命令、符号和文件名
- 支持中英文界面切换：默认跟随浏览器/系统语言，手动选择保存在 `localStorage`
- 可以选择 GDB 命令脚本（`.gdb`），每次 GDB 启动时自动 `source`；脚本里定义的命令
  可以直接在控制台使用。脚本内容保存在浏览器 `localStorage`，刷新后自动恢复
- 选择或拖入 riscv64 ELF，加载符号和 DWARF；支持 RV32/RV64 RISC-V ELF
- 选择或拖入 BFLB `coredump.log` 后按 `bugkiller_dump` 的规则解析内存段和 CRC，
  并在页面内启动简化 GDB server（RSP target），自动执行
  `target remote /dev/coredump`
- 附带 Go 服务器 `server-go/`：为每个浏览器调试会话生成 UUID，并通过 HTTPS MCP
  让本地 agent 用这个 UUID 驱动页面里的 GDB/coredump 环境
- 无需 SharedArrayBuffer，无 `-pthread`；依赖 WebAssembly JSPI
- 提供预构建的 `dist/gdb.js`、`dist/gdb.wasm` 和 `dist/gdb.wasm.gz`；Node/Go
  服务器支持 gzip 预压缩传输和 48 小时静态资源缓存

> GDB 不会在浏览器里执行 riscv64 代码。当前版本只提供静态 coredump 快照调试，
> 不提供外部 gdbserver/远程目标或源码上传。coredump target 不能 `run`/`continue`
> 执行程序。当前版本不包含源码上传功能；`list`/`frame` 需要 DWARF 记录的源文件，
> 因此源码级查看暂不可用。

## 快速开始

网页部分只依赖 Node.js（测试用 Node 26；需要 JSPI），没有 npm 依赖。MCP 服务器可选，
需要 Go 1.25.5+（见 [对接 Agent](#对接-agentmcp)）。

```sh
npm run serve
```

默认监听：

| 服务 | 端口 | 地址 |
| --- | --- | --- |
| 调试器界面 | 8080 | `http://localhost:8080/` |

浏览器打开 `http://localhost:8080/`（等价于 `/web/debugger.html`）。如果从另一
台机器访问，用 `http://<本机IP>:8080/`，并确保防火墙放行 8080。

可选环境变量：

```sh
HOST=0.0.0.0 HTTP_PORT=8080 npm run serve
```

浏览器需要 WebAssembly JSPI 和 wasm exception handling。已知支持的版本：
Chrome/Edge 137+、Firefox 153+、Safari 27+；本机在 Firefox 153.9esr 上实测通过。

`server/server.mjs` 只托管页面，不提供 MCP 会话；页面上的“允许 Agent 连接”需要
Go 服务器的 `/api/session-bridge` 和 `/ws/session`。

## 如何使用

### 加载 ELF 和 coredump

不需要运行 `bugKiller`、`bugkiller_dump` 或任何外部 gdbserver；解析和 RSP 服务
都在浏览器页面里完成。

1. 点“选择 ELF”，选择产生这次崩溃的固件 ELF（也可以直接把 ELF 拖进页面）。
2. 点“选择 coredump 日志”，选择 BFLB 串口日志文件（`.log`/`.txt` 也可以直接拖入）。
3. 页面会：
   - 严格按 `bugkiller_dump` 的规则解析 BFLB COREDUMP 日志：只识别 `v0.0.1`，
     按每行 104 字符推算 base64 行数，校验解码长度和 CRC32；
   - 默认选择有效内存最多的那一个 coredump 块（日志里可能有多个块），解析成功后
     可在顶部“块”下拉框切换；
   - 不解析 `crash*` 段语义，也不从 `mcause`/`mepc`/`mtval`/`RA:`/`SP:` 等日志
     文本行推断异常原因、PC 或寄存器；
   - 把 ELF 写入 GDB MemFS 并执行 `-file-exec-and-symbols`（如果还没有加载过）；
   - 创建内存里的 RSP target，自动执行 `target remote /dev/coredump`。
4. 新调试器界面顶部会显示程序名和目标 `coredump`，控制台打印
   `target remote /dev/coredump` 和停止位置；悬停在目标名上可以看到 coredump
   块、有效内存段和跳过段数。coredump 是静态快照，不能执行程序。

选择顺序不限：先选 coredump 再选 ELF 也可以，页面会等到 ELF 出现后再自动连接。
如果日志里有多个 coredump 块，默认使用有效内存最多的那一个，可通过顶部“块”
下拉框切换；切换会重新连接 coredump 目标，但不会重启 GDB。校验失败或截断的段
会按 `bugkiller_dump` 的规则被跳过并计数，解析器会继续处理后面的段和 coredump
块，不会让整份日志失效。解析器不会从日志文本推断异常寄存器或 PC；如果所有块都
没有有效内存段，页面会按解析失败处理，不会挂载空目标。解析失败时不会替换当前
已加载的 coredump。

页面打开后就会启动一个常驻的 wasm GDB 会话。选择 ELF、coredump、GDB 脚本时，
页面通过 GDB/MI3 依次发送 `-file-exec-and-symbols`、`target remote /dev/coredump`、
`source /scripts/user.gdb`，不会重启 GDB。切换 ELF 或 coredump 时会先发送
`-target-detach` 再重新加载/连接。只有点击“重启 GDB”才会显式重建 wasm GDB 并
重新应用当前选择。coredump 解析器和 RSP 目标模块按需懒加载。

页面还提供“清除 coredump”按钮：向当前 GDB 发送 detach，退出 coredump 快照；
ELF 和脚本保持加载，GDB 不会重启。重新加载 coredump 后会再次自动连接。点击
“重启 GDB”才会显式重建会话，并在重建后自动重新加载当前 ELF/coredump/脚本。

`bugkiller_dump` 只提取内存段，`bugKiller` 也不从日志初始化寄存器，所以页面连接
coredump 后通用寄存器和 `$pc` 初始为 0。需要回溯时，可以按 BugKiller README 的
做法手动设置日志里打印的寄存器，或设置 `$pc` 后从 TCB/栈内存恢复寄存器：

```gdb
set $pc = ...
set $sp = ...
set $ra = ...
bt
```

只加载 ELF 时也可以执行本地符号命令：

```gdb
info functions add_numbers
ptype add_numbers
info variables
info address _start
disassemble add_numbers
x/8i _start
```

`list`、`frame` 等需要读取源文件；当前版本没有源码上传/目录挂载功能，GDB 的
MemFS 里没有源文件，所以这些命令会提示找不到文件。

### 控制台

- 页面主体只有 GDB 控制台：上方是只读 xterm 输出，下方是命令输入框；页面使用
  亮色主题，xterm 调色板也按亮色背景配置。页面不提供
  调用栈、断点、反汇编、内存或寄存器侧栏；这些信息通过控制台命令查看，例如
  `bt`、`break add_numbers`、`disassemble add_numbers`、`x/16wx $sp`、
  `info registers`。
- 控制台输出区是只读 xterm；输入框由页面管理。支持历史记录（上下键）、
  `Tab` 补全和候选列表（再按 Tab 或方向键选择，Enter 接受，Esc 关闭）。补全由
  GDB/MI3 的 `-complete` 完成，因此命令、符号和文件名都能补全。GDB 自身看到的
  stdin 仍不是 TTY。
- 回车后输入框保持焦点；前一条命令尚未返回时继续输入的命令会按顺序排队。
- 在控制台输出区选中文本不会抢走输入框焦点：`Ctrl+C`（macOS 为 `Cmd+C`）复制
  选中的控制台输出，`Ctrl+V` 直接粘贴到命令输入框。

示例命令：

```gdb
info registers
bt
x/16wx $sp
x/8i $pc
info functions add_numbers
disassemble add_numbers
```

![webgdb 控制台 Tab 补全](docs/ui-completion.png)

### GDB 脚本库

- 顶部“GDB 脚本”按钮打开脚本库窗口。内置脚本来自 `web/scripts/manifest.json`
  （当前包含 `bouffalo_sdk.gdb`），点击“加载”就会写入 GDB MemFS 的
  `/scripts/user.gdb` 并执行 `source`；拖入 `.gdb` 文件或点击“选择文件”会把它
  加入“我的脚本”并自动 source。脚本里定义的命令（例如 `task_dump`）随即可以在
  控制台使用。
- 页面打开时，如果没有已保存的激活脚本，会自动加载 manifest 中
  `"default": true` 的内置脚本（当前为 `bouffalo_sdk.gdb`）；没有标记 default
  时使用第一个内置脚本。脚本库、当前激活脚本按站点保存在 `localStorage`，刷新
  页面或 GDB 启动时会自动恢复并 source；“清除当前脚本”只取消当前激活脚本，
  不删除脚本库条目，当前 GDB 中已定义的命令会保留到下次重启；刷新页面且没有
  保存的激活脚本时会重新加载默认内置脚本。
- 脚本库可以保存多个脚本，但一次只有一个激活脚本，写入固定路径
  `/scripts/user.gdb`；脚本不能 `source` 页面上没有的其他本地文件。超大脚本可能
  无法持久化（当前页面会话内仍然可用）。
- 新增内置脚本只需要把 `.gdb` 文件放到 `web/scripts/`，然后在
  `web/scripts/manifest.json` 的 `scripts` 数组里增加一条记录；需要作为默认脚本
  时加上 `"default": true`；可选的 `"description_en"` 用来提供英文界面下的描述。

![webgdb GDB 脚本库](docs/ui-scripts.png)

### 页面 API

页面暴露脚本接口，方便嵌入或自动化测试：

```js
await webgdb.loadProgram(file);       // File，通过 MI3 向当前 GDB 加载 ELF（不重启）
const parsed = await webgdb.loadCoredump(logFileOrText);
                                      // 解析日志；有 ELF 时自动连接 /dev/coredump
await webgdb.loadScript(scriptFileOrText);
                                      // 加入“我的脚本”并立即 source
await webgdb.clearScript();           // 取消当前激活脚本（不重启 GDB，脚本库保留）
await webgdb.run('info registers');   // 在 GDB 控制台执行一条命令
await webgdb.queryCompletions('print add_n');
                                      // 返回 MI3 补全候选
webgdb.mcp;                           // { enabled, state, sessionId, mcpUrl, lastError }
webgdb.toggleMcp();                   // 允许/断开 Agent 连接（等价于点击顶部按钮）
await webgdb.restart();               // 显式重启 GDB，并重新应用当前 ELF/coredump/脚本
await webgdb.clearCoredump();         // 从 coredump 目标 detach（不重启 GDB）
webgdb.consoleText();                 // xterm 输出缓冲区文本（调试/测试用）
webgdb.state;
// {
//   generation, starting, gdbReady, gdbExited, gdbFailed, running,
//   targetMode: 'none' | 'coredump', targetAttached,
//   targetOperationInProgress, setupPending, program, programLoaded,
//   script: null | { name, path, kind, id },
//   coredump: null | { name, blocks, selectedIndex, sections, warnings },
//   consoleEnabled,
//   inputValue, completionVisible
// }
```

## 对接 Agent（MCP）

`server-go/` 是第二种服务器实现，适合让本地 agent 通过 MCP 驱动浏览器里的 GDB。
GDB、ELF、coredump 仍然全部在浏览器页面里运行和保存；用户点击“允许 Agent 连接”
后，Go 服务器才为这个浏览器 WebSocket 连接分配 UUID debug session，并把 HTTPS
MCP 请求转发到这个页面。agent 在工具调用里用 UUID 选择调试环境，命令和输出都在
页面里的同一份 GDB 状态上执行，也会同时显示在页面控制台中。

### 启动 Go 服务器

依赖 Go 1.25.5+（`mcp-go` 的要求）以及已经构建好的 `dist/`、`web/`。在仓库根目录：

```sh
npm run serve:go
# 等价于：cd server-go && go run ./cmd/webgdb-server
```

Go 服务器和 `server/server.mjs` 默认端口相同，不要同时启动；需要并行时用
`-http`/`-https` 改端口。

默认监听：

| 服务 | 地址 |
| --- | --- |
| 浏览器调试界面 | `http://localhost:8080/` |
| 浏览器会话 WebSocket | `ws://localhost:8080/ws/session` |
| MCP（Streamable HTTP + HTTPS） | `https://localhost:8443/mcp` |

首次启动会在 `<root>/.webgdb/tls/` 生成 `ca.pem`、`cert.pem`、`key.pem`。证书 SAN
自动包含 `localhost`、`127.0.0.1`、`::1`、主机名和本机各网卡 IP；额外的域名/IP 用
`-tls-host` 加入，或删除该目录后重启重新生成。启动日志会打印 CA 路径。

以 Claude Code（Node.js 客户端）为例：

```sh
NODE_EXTRA_CA_CERTS="$PWD/.webgdb/tls/ca.pem" \
  claude mcp add --transport http webgdb https://localhost:8443/mcp
```

其他 MCP 客户端使用 Streamable HTTP，配置 `https://localhost:8443/mcp` 并信任
`ca.pem`。如果客户端不读 `NODE_EXTRA_CA_CERTS`，需要把 `ca.pem` 安装到它的信任库；
也可以改用 `-tls-cert`/`-tls-key` 指定正式证书。反向代理场景用 `-public-mcp-url`
告诉浏览器实际的 MCP 地址。如果从 `server-go/` 目录启动，CA 默认位于
`../.webgdb/tls/ca.pem`，以启动日志打印的路径为准。

完整的服务器选项、反向代理和子路径部署见 [部署文档](docs/DEPLOYMENT.md)。

### 浏览器端流程

1. 打开 `http://localhost:8080/`，加载 ELF 和 coredump（流程与 Node 服务器相同）。
2. 点击顶部“允许 Agent 连接”。在此之前页面不会创建 UUID，也不会连接
   `/ws/session`，服务器上不存在这个调试会话。
3. 连接后服务器生成 UUID。点“MCP 会话”可以查看 UUID、MCP 端点，以及自动生成的
   给大模型的 Prompt；Prompt 会带上当前 UUID、MCP 端点、已加载的
   ELF/coredump/脚本状态，并要求 agent 先执行 `debugger_session_info` 和
   `debugger_command(..., "help user-defined")` 查看当前可用的 helper 函数。控制台
   标题栏的 `MCP 已连接` pill 表示 WebSocket bridge 已连上。
4. 用户把浏览器里显示的 UUID 或“复制 Prompt”交给 agent。MCP 不提供列出或发现
   会话的接口，agent 必须使用用户提供的 UUID 调用 `debugger_session_info` /
   `debugger_command`。
5. 页面保持打开。连接期间界面会显示“Agent 操作期间不要关闭此浏览器窗口”的提示条。
   点击“断开 Agent 连接”会关闭 WebSocket 并销毁会话；刷新、关闭页面或断线也会结束
   旧 UUID，重新开启或重连后会生成新的 UUID。MCP 连接活跃时关闭或刷新页面会先弹出
   浏览器原生确认框；确认离开后浏览器会自动关闭 WebSocket，服务器随即清理该会话。

Agent 侧典型调用：

```text
debugger_session_info(session_id="<用户提供的 uuid>")
debugger_command(session_id="<用户提供的 uuid>", command="bt")
debugger_command(session_id="<用户提供的 uuid>", command="info registers pc")
```

### MCP 工具

| 工具 | 参数 | 说明 |
| --- | --- | --- |
| `debugger_session_info` | `session_id` | 查看用户指定 UUID 的会话状态 |
| `debugger_command` | `session_id`, `command`, `timeout_seconds`（可选） | 在用户指定 UUID 的页面 GDB 中执行一条控制台命令并返回输出 |

MCP 接口**故意不提供** `debugger_list_sessions` 之类的会话枚举工具。每个浏览器
会话的 UUID 是用户自己掌握的访问凭据，只能由用户在浏览器里复制后交给 agent，
不能通过 MCP 查询或遍历其他人的会话。使用错误 UUID 时返回的错误也不会泄露其他
活动会话的 UUID。

每个 `debugger_command` 只接受一条命令（不能含换行），默认等待 30 秒，可用
`timeout_seconds` 调整（1–300）。coredump 是静态快照，`run`/`continue`/`step`
等恢复执行的命令通常失败或超时。超时只会让 MCP 调用返回，不会强制中断浏览器里的
GDB；如果一条命令卡住，后续命令可能继续排队。命令会以 `(mcp)` 前缀回显在页面控制台。

### 安全

- UUID 是用户会话的访问凭据：页面只在“MCP 会话”窗口显示给用户本人，MCP 服务端
  不提供列出会话的工具。不要把 UUID 发布到公共日志、群聊或不可信页面。
- 需要对外暴露 MCP 时设置 `-mcp-token`（并在 agent 配置里加
  `Authorization: Bearer <token>`），或用防火墙/反向代理做访问控制。
- MCP 工具能执行任意 GDB 命令（包括修改内存/寄存器）。只给可信 agent 授权。
- 自动生成的 CA 和私钥位于 `.webgdb/tls/`，已加入 `.gitignore`；不要提交或分享私钥。

更多部署相关的安全注意事项见 [部署文档](docs/DEPLOYMENT.md#安全说明)。

### 给 Agent 的说明（llm.txt）

Node 和 Go 服务器都会在部署前缀的根路径提供 `llm.txt`：Go 服务器把
`<base>/llm.txt` 映射到 `web/llm.txt`，Node 服务器也提供同样的根路径别名。
用户可以直接把地址交给 agent 拉取：

- 公开实例：`https://open.bouffalolab.com/tools/gdb/llm.txt`
- 本地默认：`http://localhost:8080/llm.txt`
- 子路径部署：`<base>/llm.txt`

文件面向 agent 说明系统用途和限制、首次使用的依赖、浏览器操作步骤、MCP 配置
和工具参数、常用 GDB 命令及安全注意事项。源文件是 [web/llm.txt](web/llm.txt)，
页面底部也提供了“Agent 文档 (llm.txt)”链接。

## How it works

### 整体架构

```text
浏览器
  └─ 调试器界面（debugger.html + MiSession，GDB/MI3）
       └─ 只读 xterm 输出 + 自定义输入框（历史、Tab 补全）
          └─ Web Worker: dist/gdb.js + dist/gdb.wasm
               ├─ fd 0  /dev/input    page → GDB 的 stdin（无阻塞字符设备）
               ├─ fd 1  /dev/output   GDB → page
               ├─ fd 2  /dev/errors   GDB → page
               └─ /dev/coredump       GDB 的 coredump remote serial 设备
                      ▲ onCoredump / coredumpRemote
                      ▼
                  页面内 CoredumpRspServer（JS 实现的 RSP target）
                      ├─ Coredump memory segments（BFLB log）
                      ├─ ELF PT_LOAD memory
                      └─ registers（初始为 0，由 GDB 手动设置）

浏览器页面 -- 用户点击“允许 Agent 连接”后建立 /ws/session -->
  server-go（会话 UUID + HTTPS MCP /mcp）-- HTTPS --> 本地 agent
```

Go 服务器只转发命令和页面状态；GDB 和 coredump 数据始终留在浏览器里。未点击
“允许 Agent 连接”前不会建立这条连接。

### 单 GDB 会话与文件加载

新调试器界面在页面加载时启动一次 GDB。选择 ELF/coredump/脚本时，页面通过 Worker
把文件写入 GDB 的 MemFS，然后分别发送 GDB/MI3 的 `-file-exec-and-symbols`、
`-target-select remote /dev/coredump`、`source` 命令；这些操作都复用同一个 GDB
进程。只有显式点击“重启 GDB”才会重建 wasm GDB。

coredump 目标提供的内存按以下优先级叠加：

1. coredump 日志里的内存段；
2. ELF 的 `PT_LOAD` 文件内容（这样 coredump 只含 RAM 时仍能反汇编 flash 代码）；
3. ELF 的 `.bss`/零填充部分（读取时按零填充）。

如果某个地址不在这些区域中，GDB 会收到 memory error。寄存器和内存写入只修改
内存里的调试快照，不会把修改写回日志文件。

### GDB/MI3 与 JSPI

GDB 源码里没有为 coredump 加新的 serial 后端。GDB 把 `/dev/coredump` 当普通
字符设备打开，然后调用 `poll()`/`read()`。
Emscripten 的 JSPI 异步 `poll()` 会挂起 wasm 调用栈并把控制权还给 JavaScript
事件循环；页面收到数据后把字节推入字符设备队列，唤醒 GDB。stdin/stdout 同理，
都是 `web/gdb-client.mjs` 里用 MemFS 字符设备实现的。

因此构建过程只需要一个 GDB 源码补丁，不使用 Asyncify，也不需要
SharedArrayBuffer。代价是浏览器必须支持 JSPI。构建细节见
[构建与测试](docs/BUILDING.md)。

### BFLB coredump 解析器

`web/coredump.mjs` 处理 BFLB 串口格式：

```text
-+-+-+- BFLB COREDUMP v0.0.1 +-+-+-+
------ DATA BEGIN addr@len@name ------
<base64>
------ END <base64 CRC32> ------
```

`web/coredump.mjs` 按 `bugkiller_dump` 的算法处理 BFLB 串口格式：

- 只识别 `BFLB COREDUMP v0.0.1` 头；
- 按每行 104 字符推算 `DATA BEGIN` 与 `END` 之间的期望行数，行数不符、base64
  过长、解码长度不符或 CRC32 不符的段会被丢弃，并继续解析后面的段/块；
- 地址和长度按 32 位无符号数解析；块内按地址去重；
- 每个 coredump 块分别保留，页面默认选有效内存最多的块并支持顶部“块”下拉框
  切换（切换是页面扩展；`bugkiller_dump` 本身只把每个块输出为独立 bin）；
- 不解析 `crash*` 段语义，不解析 `mcause`/`mepc`/`mtval`、异常描述或 `RA:`/`SP:`
  等日志文本行，因此不会自动设置 GDB 的 PC 或寄存器。

对提供的样例日志，当前解析器提取出的每个块的段地址、长度和 payload 与
`bugkiller_dump` 的输出一致。`bugKiller` 只消费 `bugkiller_dump` 生成的 `BLCD`
二进制和 ELF 提供 GDB 服务，同样不解析日志元数据；页面连接 coredump 后寄存器
初始为 0。

### Coredump RSP target

`web/coredump-target.mjs` 解析 ELF program header，确定 XLEN 和浮点 ABI，然后用
GDB target XML 描述目标寄存器（RV32/RV64 GPR + 与该 ELF ABI 匹配的 FPU 寄存器），
实现 GDB 需要的 RSP 子集：`qSupported`、`qXfer:features:read`、寄存器读写、
内存读写、线程/附加查询、断点包（仅应答）等。它不执行指令，`continue`/`step`
会立刻返回一个停止回复。

### Agent WebSocket bridge

浏览器页面加载时不请求 `/api/session-bridge`，不创建 UUID，也不连接
`/ws/session`。只有用户点击“允许 Agent 连接”后，页面才请求
`/api/session-bridge` 读取配置并连接 `/ws/session`；服务器随即生成 UUID 并发送。
页面会按自身 URL 自动加上部署前缀，例如 `/tools/gdb` 下的页面会请求
`/tools/gdb/api/session-bridge` 和 `/tools/gdb/ws/session`。

```json
{"type":"welcome","protocol":1,"sessionId":"<uuid>"}
```

浏览器回复 `hello`（带上页面状态），之后发送 `state` 更新；服务器发送 `request`
（目前只有 `method: "gdb.command"`），浏览器回复 `response`：

```json
{"type":"request","id":"...","method":"gdb.command","params":{"command":"bt","timeoutSeconds":30}}
{"type":"response","id":"...","ok":true,"result":{"output":"...","state":{...}}}
```

连接断开时该 UUID 立即失效。服务器每 30 秒发送 WebSocket ping，90 秒没有活动就断开。
这条 WebSocket 只承载 MCP 的 `gdb.command` 和页面状态，最终由浏览器端的
GDB/MI3 console interpreter 执行（`-interpreter-exec console`）；它不是 GDB
Remote Serial Protocol 的通道。GDB 的 `target remote /dev/coredump` 只连接页面内
的 coredump RSP target（对应 bugkiller 的 gdb server），不经过 WebSocket，也没有
任何外部 gdbserver。

实现见 `server-go/internal/webgdb/hub.go`、`mcp.go`、`tls.go` 和
`web/session-bridge.mjs`。

## 已知限制

- **只支持 coredump 快照**：没有内置 riscv64 模拟器，也不提供外部 gdbserver/
  远程目标；coredump RSP target 是静态快照，不能执行程序。
- **界面仅控制台**：新调试器页面只保留 GDB 控制台和命令输入框；调用栈、断点、
  反汇编、内存、寄存器都通过 `bt`、`break`、`disassemble`、`x/`、
  `info registers` 等 GDB 命令查看。
- **源码上传未包含**：当前版本不提供源码文件/目录选择和挂载，`list`/`frame`
  无法读取 DWARF 源文件；`info line` 仍可显示路径和行号。
- **BFLB 日志支持范围**：只实现了 BFLB COREDUMP v0.0.1 串口格式；其他厂商/
  格式的 coredump 需要扩展解析器。日志里的地址和长度按 `bugkiller_dump` 的
  32 位无符号数规则解析，段负载按无符号小端处理。
- **寄存器**：`bugkiller_dump` 只提取内存段，`bugKiller` 也不从日志初始化寄存器；
  页面连接 coredump 后通用寄存器和 `$pc` 初始为 0。`bt` 需要手动设置
  `$pc`/`$sp`/`$ra` 等寄存器，或按 BugKiller README 的 `task_dump` 方法从 RTOS TCB
  恢复。
- **多 coredump 块**：默认选择有效内存最多的块，可在顶部“块”下拉框切换；不支持
  多核视图。
- **内存覆盖范围**：只提供日志里的段和 ELF `PT_LOAD`；未覆盖地址会返回 memory
  error。coredump 日志会整体在页面内解析并保留所有 coredump 块以支持切换，超大
  日志会占用相应内存，当前不支持懒加载。
- **浏览器要求**：WebAssembly JSPI + wasm exception handling。已知支持 JSPI 的
  浏览器版本：Chrome/Edge 137+、Firefox 153+、Safari 27+；
  本机在 Firefox 153.9esr 上实测通过。当前构建还使用了 `-sJSPI_EXPORTS=main`。
- **Tab 补全范围**：调试器界面通过 MI3 `-complete` 实现命令、符号和文件名补全。
  GDB 自身看到的 stdin 不是 TTY，输入行编辑和历史由页面实现；只使用 GDB 的
  补全结果，没有语义高亮或 LSP。
- **目标范围**：只构建了 `riscv64-unknown-elf`。GDB 目标本身可以加载 RV32/RV64
  RISC-V ELF；coredump RSP target 支持 RV32/RV64，浮点 ABI 支持 soft/single/double
  （quad 暂不支持）。
- **功能裁剪**：构建时关闭了 Python、TUI、线程、模拟器、debuginfod、LZMA、
  Zstd、xxhash、Babeltrace、Intel PT 等，并在源码级移除了部分语言前端和调试
  子系统；当前只保留 C、C++、asm 和 minimal 语言。完整列表和裁剪方式见
  [构建与测试](docs/BUILDING.md#gdb-源码补丁)。
- **Go MCP 服务器**：默认 MCP 端点没有认证，UUID 只是会话标识；暴露到不可信网络
  前设置 `-mcp-token` 或用防火墙限制，详见 [部署文档](docs/DEPLOYMENT.md#安全说明)。

## 文档

- [构建与测试](docs/BUILDING.md)：依赖版本、wasm GDB 构建步骤、编译参数、GDB
  源码补丁、测试、目录结构和 GPL 对应源码包
- [部署](docs/DEPLOYMENT.md)：Go 服务器选项、反向代理、子路径部署和安全注意事项
- [给 Agent 的说明](web/llm.txt)：部署后可通过 `<base>/llm.txt` 拉取，介绍用途、
  依赖、操作步骤、MCP 配置和限制

## 许可

本项目的原创代码由 **BSD-3-Clause** license 发布，版权人 Virus.V（BA4VVT），
全文见 [LICENSE](LICENSE)。所依赖的第三方组件请参考各自的 license：其中
`dist/gdb.*` 和 `patches/` 中的 GDB 组件按 **GPL-3.0-or-later** 分发，
其余组件（GMP、MPFR、Expat、xterm.js、Go 模块、Emscripten 运行时等）保留
各自的许可证。

再分发 `dist/gdb.*` 时需按 GPLv3 提供对应源码，方法见
[构建与测试](docs/BUILDING.md#发布与-gpl-源码)。

相关参考：

- [BugKiller](https://github.com/Virus-V/bugkiller)：博流 BL60x 系列的 GDB 调试
  工具，支持 JTAG 在线调试和离线异常现场调试。
- [bugkiller_dump](https://github.com/Virus-V/bugkiller_dump)：Bouffalo Lab
  coredump 日志解析器；本项目 coredump 的解析规则以它为准。
- [wasm-webterm](https://github.com/cryptool-org/wasm-webterm)：早期 GDB wasm
  方案里使用的 xterm.js terminal addon。
- Emscripten [JSPI 文档](https://emscripten.org/docs/porting/asyncify.html) 与
  [V8 JSPI 博客](https://v8.dev/blog/jspi)。
