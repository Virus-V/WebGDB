# 构建与测试

本文档记录 webgdb 的源码依赖、wasm GDB 构建方法、GDB 源码补丁、测试和发布材料。
运行与使用说明见 [README](../README.md)，生产部署见 [DEPLOYMENT.md](DEPLOYMENT.md)。

## 目录结构

```text
binutils/                  原始 binutils-gdb 源码（未修改，不跟踪）
deps/                      GMP / MPFR / Expat 源码和 tarball（tarball 跟踪，解压目录不跟踪）
build/                     构建目录、日志、wasm 依赖 prefix（不跟踪）
dist/                      gdb.js + gdb.wasm + gdb.wasm.gz（最终网页产物）
docs/                      文档与 UI 截图
LICENSE                    本仓库原创代码的 BSD-3-Clause 许可证
patches/                   GDB 源码补丁
scripts/                   build-deps.sh / build-gdb.sh / build-all.sh / make-source-bundle.sh
server/server.mjs          静态服务器
server-go/                 Go 服务器：浏览器会话 + HTTPS MCP + 静态文件
  cmd/webgdb-server/       命令行入口
  internal/webgdb/         WebSocket 会话 hub、MCP、TLS 和静态文件
test/                      离线 / coredump / 浏览器 / MCP 测试和测试固件
tools/                     本地 Firefox / MCP 会话辅助工具
web/                       浏览器页面、xterm.js、worker、GDB 客户端封装
  debugger.html/.css/.js   MI3 调试器界面
  mi-parser.mjs / mi-session.mjs  GDB/MI3 解析器和串行命令会话
  session-bridge.mjs       浏览器 <-> Go 服务器 debug session WebSocket bridge
  scripts/                 内置 GDB 脚本和 manifest.json
  coredump.mjs             BFLB coredump.log 解析器
  coredump-target.mjs      ELF 内存 + 页面内 GDB RSP target
```

本仓库跟踪网页代码、构建脚本、GDB 补丁、测试与测试固件、`dist/gdb.js` /
`dist/gdb.wasm` / `dist/gdb.wasm.gz`、文档、依赖 tarball。

以下本地输入/中间产物不纳入版本控制（见 `.gitignore`）：

- `binutils/`：上游 binutils-gdb 源码树（约 1.2GB，自身也是独立 git 仓库）；
- `build/`：编译中间产物、日志和 wasm 依赖 prefix；
- `node_modules/`；
- `deps/gmp-6.3.0/`、`deps/mpfr-4.2.2/`、`deps/libexpat-R_2_9_0/`：从
  tarball 解压出的依赖源码，`scripts/build-deps.sh` 会自动解压；
- `webgdb-server`、`.webgdb/`、`.cache/` 等本地构建/运行产物。

重新构建前，请把 GDB 16.0.50 对应的 binutils-gdb 源码放在 `binutils/`。

## 依赖

本机已使用并验证的版本：

| 组件 | 版本 |
| --- | --- |
| Emscripten / emsdk | 6.0.13 |
| GDB / binutils 源码 | GDB 16.0.50.DATE-git（binutils-gdb commit `749dde138e7b2c5f407cc58a42fa8929fdef10ea`，本地 `binutils/`，不纳入版本控制） |
| GMP | 6.3.0 |
| MPFR | 4.2.2 |
| Expat | 2.9.0 |
| 主机编译工具 | gcc、bison、flex、autoconf、automake、libtool、makeinfo、file |

`binutils/` 是本地原始源码目录，构建时不会改它。脚本会把它复制到
`build/src/binutils-gdb/`，并复制 GMP/MPFR/Expat 源码到 `build/src/`，再在
`build/` 里做交叉构建。

如果还没有 emsdk：

```sh
git clone https://github.com/emscripten-core/emsdk.git
cd emsdk
./emsdk install 6.0.13
./emsdk activate 6.0.13
source ./emsdk_env.sh
```

仓库跟踪以下依赖 tarball；`build-deps.sh` 会从 tarball 解压到 `build/src/`，
解压后的 `deps/` 源码目录不纳入版本控制：

- `deps/gmp-6.3.0.tar.xz`
- `deps/mpfr-4.2.2.tar.xz`
- `deps/expat-2.9.0.tar.gz`

## 一键构建

```sh
npm run build
# 等价于
bash scripts/build-all.sh
```

脚本分两步，也可以单独运行：

```sh
bash scripts/build-deps.sh   # 生成 build/prefix/lib/lib{gmp,mpfr,expat}.a
bash scripts/build-gdb.sh    # 编译 GDB 并复制到 dist/
```

脚本会自动：

1. 把 `binutils/` 复制到 `build/src/binutils-gdb/`；
2. 给副本按顺序打上 `patches/0001-enum-flags-wasm-clang.patch` 和
   `patches/0002-trim-wasm-gdb.patch`；
3. 构建 wasm 版 GMP/MPFR/Expat；
4. `emconfigure` GDB，`emmake make all-gdb`；
5. 把 `gdb/gdb` 和 `gdb/gdb.wasm` 复制为 `dist/gdb.js`、`dist/gdb.wasm`，并用
   `gzip -9 -n` 生成 `dist/gdb.wasm.gz`。

重新配置可以删除 `build/build-gdb/` 后再执行 `scripts/build-gdb.sh`。

当前发布产物约为 `dist/gdb.js`（95 KB）、`dist/gdb.wasm`（3.9 MB）和
`dist/gdb.wasm.gz`（1.7 MB），相比未裁剪的 6.3 MB 减少约 35%。Node/Go 服务器
在请求带 `Accept-Encoding: gzip` 时直接发送 `.gz` 并带 `Content-Encoding: gzip`，
浏览器透明解压，服务端不做在线压缩；`gdb.wasm` / `gdb.wasm.gz` 响应带 48 小时
缓存（`Cache-Control: public, max-age=172800`）。

## 关键配置

```sh
emconfigure ../src/binutils-gdb/configure \
  --target=riscv64-unknown-elf \
  --build=x86_64-linux-gnu \
  --host=wasm32-unknown-emscripten \
  --disable-nls --disable-werror --disable-threading \
  --disable-source-highlight --disable-tui --disable-sim \
  --disable-libctf --disable-libbacktrace --disable-plugins \
  --without-python --without-guile --without-debuginfod --without-xxhash \
  --without-lzma --without-zstd --without-babeltrace --without-intel-pt \
  --with-gmp=$PREFIX --with-mpfr=$PREFIX \
  --with-expat --with-libexpat-prefix=$PREFIX
```

### 编译器与链接参数

```sh
CFLAGS="-Oz -flto -fwasm-exceptions -sWASM_LEGACY_EXCEPTIONS=0 -sSUPPORT_LONGJMP=wasm"
CXXFLAGS="$CFLAGS"
LDFLAGS="-flto -fwasm-exceptions -sWASM_LEGACY_EXCEPTIONS=0 -sSUPPORT_LONGJMP=wasm"
CPPFLAGS="-D__STDC_ISO_10646__=201706L -Dposix_spawnp=posix_spawn"

# 最终链接（通过 LOADLIBES，只影响 gdb 的链接）
-sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=64MB -sSTACK_SIZE=8MB
-sEXIT_RUNTIME=1 -sENVIRONMENT=web,worker,node
-sMODULARIZE=1 -sEXPORT_NAME=createGdb -sINVOKE_RUN=0
-sFORCE_FILESYSTEM=1 -sEXPORTED_RUNTIME_METHODS=callMain,FS
-sJSPI -sJSPI_EXPORTS=main
```

还有这些 configure 探测的“正确答案”（Emscripten libc 的探测结果不可靠）：

```sh
bash_cv_signal_vintage=posix
ac_cv_func_psignal=yes
ac_cv_func_posix_spawn=yes ac_cv_func_posix_spawnp=yes
ax_cv_PTHREAD_CLANG=no PTHREAD_LIBS=-lpthread
```

## GDB 源码补丁

`patches/0001-enum-flags-wasm-clang.patch` 是上游 GDB 的 enum-flags 修复
（PR 31331）。GDB 用 `T(-1) < T(0)` 判断枚举是否有符号；Clang 20+ 在
`-Wenum-constexpr-conversion` 变成硬错误后，这种在常量表达式里把 -1 转成
枚举值的写法会编译失败。补丁改用 `std::underlying_type` 并限制 `operator~`。
改动位于 `gdbsupport/enum-flags.h`、`include/diagnostics.h` 和对应的单元测试。

`patches/0002-trim-wasm-gdb.patch` 是 wasm 体积裁剪补丁：修改
`gdb/Makefile.in`、`gdb/configure`/`gdb/configure.ac`、`gdb/configure.tgt`、
`gdb/language.c`、`gdb/dwarf2/frame.c`，并新增 `gdb/wasm-trim-stubs.c` 为被移除
的模块提供最小链接桩。它移除了非 C/C++ 语言前端、record/btrace、tracepoint 与
trace 文件、compile、auto-load、DTrace/SystemTap probe、共享库支持、非 ELF 符号
读者、JIT、gcore、Ravenscar 支持等；Expat、GMP/MPFR、zlib、readline 等项目依赖
保持不变。

裁剪后的 GDB 只保留 C、C++、asm 和 minimal 语言。`trace`/`ftrace`/`strace`
命令仍由 breakpoint 代码注册，但实际 tracepoint 下载与跟踪不可用。

## 发布与 GPL 源码

发布 `dist/gdb.*` 时，这个 GDB 源码 commit、`patches/`、构建脚本和依赖源码
都必须作为对应源码提供。运行 `scripts/make-source-bundle.sh` 可生成发布用的
源码包：

```sh
bash scripts/make-source-bundle.sh
# 或指定输出路径
bash scripts/make-source-bundle.sh build/webgdb-sources.tar.xz
```

脚本从 `binutils/`（可用 `GDB_SRC` 覆盖）导出 GDB 源码，加入 `patches/`、
`scripts/`、`deps/` 下的依赖 tarball、`LICENSE`、`README.md` 和 `docs/`，
并生成 `.sha256` 校验文件。把生成的源码包作为 release asset 和
`dist/gdb.*` 一起发布。

## 测试

Node 测试在 Node 26 下跑过；Go 测试需要 Go 1.25.5+。

```sh
npm test                    # 离线加载 ELF：符号、DWARF、反汇编
npm run test:mi             # GDB/MI3 解析器和串行命令会话
npm run test:coredump       # coredump 解析器 + 内置 RSP target（RV32/RV64）
npm run test:debugger       # Firefox headless，只含控制台的 MI3 界面（补全、脚本）
npm run test:base           # 子路径部署的 base path 推导
npm run test:go             # Go 单元/集成测试
npm run test:mcp            # Firefox headless，Go server + HTTPS MCP（部署在 /tools/gdb 子路径）
npm run test:all            # 七个一起跑
```

- `test/test-gdb.mjs` 不需要任何外部服务。
- `test/test-mi.mjs` 不需要任何外部服务；它验证 MI 解析（结果/异步/流记录、
  转义、嵌套列表、增量输入）和 MiSession 的串行队列、运行状态与补全命令引用。
- `test/test-coredump.mjs` 不需要浏览器：它验证真实 BFLB 样例日志的解析，
  与 `bugkiller_dump` 一致的版本/行数/CRC 规则、损坏段后继续解析、多块日志切换，
  以及不解析日志文本元数据、寄存器初始为 0 的行为；并用内置 RSP target 和 wasm
  GDB 完成 RV64 double-float、RV32 single-float 和 RV32 double-float ABI 的连接、
  手动设置寄存器后的回溯和内存读取。
- `test/test-debugger.mjs` 需要 `firefox`（也可用 `FIREFOX=/path/to/firefox` 指定）。
  它在真实 iframe 中运行调试器界面，检查：页面只有控制台（没有调用栈/断点/反汇编/
  内存/寄存器面板）、GDB 在页面加载时自动启动且后续加载 ELF/coredump/脚本不会重启
  GDB、先 coredump 后 ELF 的自动连接、MI3 Tab 补全、控制台命令输出、选中控制台输出
  时输入框保持焦点且 Ctrl+C/Ctrl+V 可用、失败命令的错误只打印一次、多 coredump
  块切换、无效 coredump 日志不替换当前目标、清除 coredump 只 detach、显式重启后
  重新应用当前选择、内置脚本默认自动加载、拖入自定义脚本后自动 source、脚本库
  切换/清除和持久化。
- `server-go/internal/webgdb` 的 Go 测试用伪造的 WebSocket 浏览器和 MCP 客户端
  覆盖 UUID 会话、命令超时、断线清理、HTTPS MCP、Bearer token、TLS 证书生成和
  静态文件路径限制。
- `test/test-basepath.mjs` 验证页面在 `/<prefix>/web/debugger.html` 和根路径下的
  base path 推导。
- `test/test-mcp-bridge.mjs` 需要 `firefox` 和 `go`。它会构建 Go server 并以
  `/tools/gdb` 为 base path，在真实浏览器页面加载 ELF/coredump，确认点击“允许 Agent
  连接”前没有 UUID/WebSocket，然后通过 HTTPS MCP 用 UUID 手动设置 `$pc`/`$sp`/
  `$ra` 并执行 `bt` 和 `info registers pc`，并确认 MCP 工具列表里没有会话枚举接口、
  错误提示不会泄露其他会话 UUID；还会检查 MCP 会话活跃时关闭页面会触发确认，
  断开后确认会被移除。

### 手动会话工具

`tools/webgdb-browser.mjs` 使用 Firefox Marionette 打开调试器页面，上传 ELF 和
coredump、点击“允许 Agent 连接”，打印 `WEBGDB_SESSION {...}` 后保持浏览器和 MCP
会话打开，适合手动或交给 agent 调试线上/本地实例：

```sh
node tools/webgdb-browser.mjs --url http://127.0.0.1:8080/ \
  --elf test/fixtures/hello.elf --log test/fixtures/hello-coredump.log
```

需要 Firefox ESR 和 Node.js 26；可用 `FIREFOX=/path/to/firefox` 指定浏览器。
Ctrl-C 关闭浏览器并结束会话，更多选项见 `--help`。

测试固件：

- `test/fixtures/hello.elf`：RV64 double-float 测试程序；
- `test/fixtures/hello-rv32.elf`：RV32 single-float 测试程序；
- `test/fixtures/hello-rv32d.elf`：RV32 double-float 测试程序；
- `test/fixtures/hello-coredump.log` / `hello-rv32-coredump.log`：与测试程序配套的
  合成 BFLB coredump 日志（含栈内存和带缺省终止符的内存字符串；日志里的文本元数据
  不会被解析）；
- `test/fixtures/bflb-coredump.log`：真实 BFLB 串口日志样例（含多个 coredump 块、
  若干损坏段以验证容错）；
- `test/fixtures/hello-script.gdb`：定义 `hello_from_script` 命令的测试脚本；
- `test/fixtures/hello.c` 是不依赖 libc 的静态测试程序，构建命令在
  `test/fixtures/build.sh`。

`docs/ui-coredump.png` 是调试器界面用测试固件在浏览器实测时的截图；
`docs/ui-completion.png` 展示控制台的 Tab 补全候选列表，`docs/ui-scripts.png`
展示脚本库窗口。

## 开发笔记：GDB 输出高亮

GDB 16 自带 `set style` 颜色配置（address、function、variable、filename、
disassembler 的 mnemonic/register/immediate/comment 等）。在 CLI 模式下，当 stdout
是终端且 `TERM` 非空时，GDB 会输出 ANSI 转义序列，xterm.js 可以直接渲染。实测把
CLI 模式的输出设备标记为 TTY 并设置 `TERM=xterm-256color` 后，`disassemble` 的地址、
助记符、寄存器、立即数都会带颜色。

当前调试器界面走 GDB/MI3。GDB 的 CLI 输出经过 `mi_console_file`，这个流没有实现
`can_emit_style_escape()`，所以 `-interpreter-exec console "..."` 的输出不会带样式；
即使执行 `set style enabled on` 也不会出现 ANSI。此外当前 wasm 版本的 `/dev/output`
没有作为 TTY 暴露，Emscripten 环境里也没有 `TERM`。构建还使用了
`--disable-source-highlight`，源码语法高亮本身不可用。

后续如果要实现高亮，可以考虑：

1. 修改 GDB 的 `mi-console.c` 让 MI console 透传样式，并处理 TTY/`TERM`（需要重新
   编译 wasm；源码高亮还需要额外的 source-highlight 支持）；
2. 在浏览器端按 GDB 输出文本做启发式着色（反汇编、回溯、寄存器、hex 等），不用
   重编译 GDB，但不如 GDB 内部语义准确。

目前调试器界面的控制台没有启用 GDB 原生高亮；xterm.js 的亮色 ANSI 调色板已经配置好，
后续启用高亮时可直接使用。
