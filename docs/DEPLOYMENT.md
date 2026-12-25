# 部署

本文档说明 Go MCP 服务器的选项、生产环境反向代理部署和子路径部署。
日常使用和 agent 对接流程见 [README](../README.md)。

## 服务器选项

```sh
cd server-go
go run ./cmd/webgdb-server \
  -http 127.0.0.1:8080 -https 127.0.0.1:8443 \
  -mcp-token "$WEBGDB_MCP_TOKEN"
```

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `-root` | 自动识别仓库根目录 | 包含 `web/`、`dist/` 的目录 |
| `-http` | `:8080` | 浏览器界面和会话 WebSocket；设为空字符串关闭 |
| `-https` | `:8443` | MCP HTTPS 监听；设为空字符串关闭 |
| `-base-path` | 空 | 部署在子路径时的前缀，例如 `/tools/gdb`；页面、API、WebSocket、MCP 都在该前缀下 |
| `-mcp-on-http` | `false` | 在 HTTP 监听上同时挂载 MCP；仅用于 TLS 终止的反向代理后面，需配合 `-public-mcp-url` |
| `-tls-dir` | `<root>/.webgdb/tls` | 自动生成 CA/服务器证书的位置 |
| `-tls-cert`, `-tls-key` | 空 | 使用自定义证书（需同时提供） |
| `-tls-host` | 可重复 | 给自动生成证书追加 SAN |
| `-public-mcp-url` | 空 | 在浏览器里显示/返回的公开 MCP URL，用于反向代理 |
| `-mcp-path` | `/mcp` | MCP 路径，自动拼接在 `-base-path` 后 |
| `-mcp-token` | `$WEBGDB_MCP_TOKEN` | 可选 Bearer token；MCP 请求必须带 `Authorization: Bearer ...` |
| `-log-level` | `info` | `debug`/`info`/`warn`/`error` |

Go 服务器也支持 `-https ""` 只保留浏览器页面，或 `-http ""` 只提供 MCP。
`-https "" -mcp-on-http -public-mcp-url https://<域名>/mcp` 用于反向代理终止 TLS
的部署。`/healthz` 返回会话数量和 MCP URL，`/api/session-bridge` 给浏览器页面发现
bridge 地址。

## 反向代理部署

推荐让反向代理终止 TLS，Go 服务器只监听 `127.0.0.1` 的 HTTP，并把 MCP 也挂在这个
HTTP 监听上。这样 Go 不需要生成自签名证书，浏览器和 agent 都只看到反向代理的正式
证书。

### 1. 构建并准备运行目录

```sh
cd server-go
go build -o webgdb-server ./cmd/webgdb-server
mkdir -p /opt/webgdb
cp webgdb-server /opt/webgdb/
cp -r ../web ../dist /opt/webgdb/
cp ../LICENSE /opt/webgdb/
```

生产环境需要 `web/`、`dist/` 和 `LICENSE`（页面底部的许可链接需要它）；
`test/` 目录只有测试页面会用到，可以不复制。

### 2. 启动 Go 服务器

```sh
WEBGDB_MCP_TOKEN=change-me /opt/webgdb/webgdb-server \
  -root /opt/webgdb \
  -http 127.0.0.1:8080 \
  -https "" \
  -mcp-on-http \
  -public-mcp-url https://gdb.example.com/mcp
```

- `-https ""` 关闭 Go 自己的 TLS 监听，也不会生成 `.webgdb/tls/`。
- `-mcp-on-http` 在 HTTP 的 `/mcp` 上挂载 MCP，供反向代理转发。
- `-public-mcp-url` 是浏览器 `/api/session-bridge` 返回的对外 MCP 地址；这个主机名
  同时会加入 MCP 的 Host allowlist。
- `-mcp-token` 默认读取 `WEBGDB_MCP_TOKEN`。反向代理后面建议设置 token，不要暴露
  无认证 MCP。

systemd 示例：

```ini
[Unit]
Description=webgdb MCP server
After=network-online.target

[Service]
User=webgdb
EnvironmentFile=/etc/webgdb.env
ExecStart=/opt/webgdb/webgdb-server -root /opt/webgdb -http 127.0.0.1:8080 -https "" -mcp-on-http -public-mcp-url https://gdb.example.com/mcp
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

`/etc/webgdb.env`：

```sh
WEBGDB_MCP_TOKEN=change-me
```

### 3. 反向代理

代理需要满足：

- 对 `https://gdb.example.com` 终止 TLS；
- 把 `/` 和 `/ws/session` 转发到 `http://127.0.0.1:8080`；其中 `/ws/session` 需要允许 WebSocket Upgrade；
- 把 `/mcp` 转发到同一个上游，关闭响应缓冲并设置较长读超时（MCP 的 SSE/长连接）；
- 保留原始 `Host` 头，否则浏览器的 WebSocket Origin 校验和 MCP Host 校验会失败；
- 使用独立域名，不要把页面挂在子路径下（页面使用 `/web/...`、`/api/...` 绝对路径）。

Caddy 示例（自动 HTTPS、WebSocket、SSE）：

```caddyfile
gdb.example.com {
    reverse_proxy 127.0.0.1:8080 {
        flush_interval -1
    }
}
```

Nginx 示例（`map` 放在 `http {}` 中）：

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name gdb.example.com;
    ssl_certificate     /etc/letsencrypt/live/gdb.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/gdb.example.com/privkey.pem;

    location /ws/session {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
    }

    location /mcp {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
    }

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

如果使用自定义的 MCP 路径，同时设置 `-mcp-path` 和 `-public-mcp-url`，并相应修改
代理的 `location`。

### 4. 配置 agent 和浏览器

Agent 的 MCP URL 是 `https://gdb.example.com/mcp`。设置 token 时带上
`Authorization: Bearer <token>`，例如：

```sh
claude mcp add --transport http webgdb https://gdb.example.com/mcp \
  --header "Authorization: Bearer $WEBGDB_MCP_TOKEN"
```

浏览器打开 `https://gdb.example.com/`，加载 ELF/coredump 后点击“允许 Agent 连接”。
页面会自动使用 `wss://gdb.example.com/ws/session`，弹窗里的 MCP 地址也是
`-public-mcp-url` 配置的地址。这里不需要安装自签名 CA，因为对外证书由反向代理
提供。

### 5. 部署到子路径（例如 `/tools/gdb`）

如果部署在 `https://open.bouffalolab.com/tools/gdb`，启动时增加
`-base-path /tools/gdb`，并让反向代理保留这个前缀转发：

```sh
WEBGDB_MCP_TOKEN=change-me /opt/webgdb/webgdb-server \
  -root /opt/webgdb \
  -http 127.0.0.1:8080 \
  -https "" \
  -base-path /tools/gdb \
  -mcp-on-http \
  -public-mcp-url https://open.bouffalolab.com/tools/gdb/mcp
```

- 页面：`https://open.bouffalolab.com/tools/gdb/`
- MCP：`https://open.bouffalolab.com/tools/gdb/mcp`
- 自动建立的 WebSocket：`wss://open.bouffalolab.com/tools/gdb/ws/session`

前端会根据页面路径自动算出 `/tools/gdb` 前缀，因此 API 和 WebSocket 不需要额外
配置。

Nginx 配置（沿用前面的 `map $http_upgrade $connection_upgrade`；`proxy_pass`
末尾不要加 `/`，否则会剥掉前缀）：

```nginx
location = /tools/gdb {
    return 301 /tools/gdb/;
}

location /tools/gdb/ws/session {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_read_timeout 1h;
    proxy_send_timeout 1h;
}

location /tools/gdb/mcp {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 1h;
    proxy_send_timeout 1h;
}

location /tools/gdb/ {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

Caddy 配置（`handle` 保留前缀；不要用会剥离前缀的 `handle_path`）：

```caddyfile
open.bouffalolab.com {
    redir /tools/gdb /tools/gdb/ 308
    handle /tools/gdb/* {
        reverse_proxy 127.0.0.1:8080 {
            flush_interval -1
        }
    }
}
```

Agent 配置：

```sh
claude mcp add --transport http webgdb \
  https://open.bouffalolab.com/tools/gdb/mcp \
  --header "Authorization: Bearer $WEBGDB_MCP_TOKEN"
```

如果不使用 `-mcp-on-http`，也可以让代理把 `/mcp` 转发到 Go 自己监听的 HTTPS
`8443`（代理需要信任 `.webgdb/tls/ca.pem`），但证书配置和 Host/SNI 处理更复杂，
一般优先使用上面的 TLS 终止模式。

## 安全说明

- UUID 是用户会话的访问凭据：页面只在“MCP 会话”窗口显示给用户本人，MCP 服务端
  不提供列出会话的工具。不要把 UUID 发布到公共日志、群聊或不可信页面。
- 需要对外暴露 MCP 时同时设置 `-mcp-token`（并在 agent 配置里加
  `Authorization: Bearer <token>`），或用防火墙/反向代理做访问控制。
- MCP 工具能执行任意 GDB 命令（包括修改内存/寄存器）。只给可信 agent 授权。
- 自动生成的 CA 和私钥位于 `.webgdb/tls/`，已加入 `.gitignore`；不要提交或分享私钥。
- 自签名证书适合本机/可信局域网；跨网络部署请用正式证书和 `-public-mcp-url`。
