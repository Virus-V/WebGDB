package webgdb

import (
	"context"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/mark3labs/mcp-go/client"
	"github.com/mark3labs/mcp-go/client/transport"
	"github.com/mark3labs/mcp-go/mcp"
)

func quietLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func newTestServer(t *testing.T, mutate func(*Config)) *Server {
	t.Helper()
	cfg := Config{
		Root:     t.TempDir(),
		HTTPAddr: ":0",
		Logger:   quietLogger(),
	}
	if mutate != nil {
		mutate(&cfg)
	}
	srv, err := New(cfg)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	return srv
}

type fakeBrowser struct {
	t     *testing.T
	conn  *websocket.Conn
	id    string
	done  chan struct{}
	state json.RawMessage
}

func connectFakeBrowser(t *testing.T, httpURL string, hub *Hub) *fakeBrowser {
	t.Helper()
	wsURL := "ws" + strings.TrimPrefix(httpURL, "http") + "/ws/session"
	conn, response, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		if response != nil {
			t.Fatalf("dial browser websocket: %v (status %s)", err, response.Status)
		}
		t.Fatalf("dial browser websocket: %v", err)
	}
	var welcome welcomeMessage
	if err := conn.ReadJSON(&welcome); err != nil {
		t.Fatalf("read welcome: %v", err)
	}
	if welcome.Type != messageWelcome || welcome.Protocol != ProtocolVersion || welcome.SessionID == "" {
		t.Fatalf("unexpected welcome: %+v", welcome)
	}
	state, err := json.Marshal(map[string]any{
		"gdbReady":       true,
		"starting":       false,
		"gdbFailed":      false,
		"gdbExited":      false,
		"running":        false,
		"setupPending":   0,
		"targetMode":     "coredump",
		"targetAttached": true,
		"program":        "hello.elf",
		"programLoaded":  true,
		"consoleEnabled": true,
		"coredump":       map[string]any{"name": "hello-coredump.log"},
	})
	if err != nil {
		t.Fatalf("marshal fake state: %v", err)
	}
	if err := conn.WriteJSON(helloMessage{
		Type:     messageHello,
		Protocol: ProtocolVersion,
		Client:   &browserClient{Name: "webgdb-test", Version: "0.1.0"},
		State:    state,
	}); err != nil {
		t.Fatalf("send hello: %v", err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		info, ok := hub.Get(welcome.SessionID)
		if ok && info.Ready {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("session %s did not become ready", welcome.SessionID)
		}
		time.Sleep(5 * time.Millisecond)
	}
	browser := &fakeBrowser{t: t, conn: conn, id: welcome.SessionID, state: state}
	t.Cleanup(func() {
		_ = conn.Close()
		if browser.done != nil {
			<-browser.done
		}
	})
	return browser
}

func (b *fakeBrowser) serve(responder func(command string) (string, error)) {
	done := make(chan struct{})
	b.done = done
	go func() {
		defer close(done)
		for {
			_ = b.conn.SetReadDeadline(time.Now().Add(15 * time.Second))
			_, data, err := b.conn.ReadMessage()
			if err != nil {
				return
			}
			var envelope struct {
				Type string `json:"type"`
			}
			if json.Unmarshal(data, &envelope) != nil || envelope.Type != messageRequest {
				continue
			}
			var request requestMessage
			if json.Unmarshal(data, &request) != nil {
				continue
			}
			var params gdbCommandParams
			_ = json.Unmarshal(request.Params, &params)
			output, err := responder(params.Command)
			response := responseMessage{Type: messageResponse, ID: request.ID}
			if err != nil {
				response.Error = &wireError{Message: err.Error()}
			} else {
				response.OK = true
				response.Result = &commandResult{
					Output: output,
					State:  b.state,
				}
			}
			if err := b.conn.WriteJSON(response); err != nil {
				return
			}
		}
	}()
}

func TestHubCommandRoundTrip(t *testing.T) {
	srv := newTestServer(t, nil)
	httpServer := httptest.NewServer(srv.HTTPHandler())
	defer httpServer.Close()
	browser := connectFakeBrowser(t, httpServer.URL, srv.Hub())
	browser.serve(func(command string) (string, error) {
		return "answer:" + command, nil
	})

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	result, err := srv.Hub().Command(ctx, browser.id, "bt")
	if err != nil {
		t.Fatalf("Command: %v", err)
	}
	if result.Output != "answer:bt" {
		t.Fatalf("unexpected output %q", result.Output)
	}

	info, ok := srv.Hub().Get(browser.id)
	if !ok {
		t.Fatal("session disappeared")
	}
	if !info.Ready || info.BrowserName != "webgdb-test" {
		t.Fatalf("unexpected session info: %+v", info)
	}
	var state BrowserState
	if err := json.Unmarshal(info.State, &state); err != nil {
		t.Fatalf("decode state: %v", err)
	}
	if !state.GDBReady || state.TargetMode != "coredump" || state.Program == nil || *state.Program != "hello.elf" {
		t.Fatalf("unexpected state: %+v", state)
	}
}

func TestHubCommandNotFound(t *testing.T) {
	srv := newTestServer(t, nil)
	httpServer := httptest.NewServer(srv.HTTPHandler())
	defer httpServer.Close()
	browser := connectFakeBrowser(t, httpServer.URL, srv.Hub())
	_, err := srv.Hub().Command(context.Background(), "missing", "bt")
	if !errors.Is(err, ErrSessionNotFound) {
		t.Fatalf("expected ErrSessionNotFound, got %v", err)
	}
	var notFound *SessionNotFoundError
	if !errors.As(err, &notFound) {
		t.Fatalf("expected SessionNotFoundError, got %T", err)
	}
	if strings.Contains(notFound.Error(), "active sessions") ||
		strings.Contains(notFound.Error(), browser.id) {
		t.Fatalf("not-found error leaked another session: %v", notFound)
	}
}

func TestHubCommandTimeout(t *testing.T) {
	srv := newTestServer(t, nil)
	httpServer := httptest.NewServer(srv.HTTPHandler())
	defer httpServer.Close()
	browser := connectFakeBrowser(t, httpServer.URL, srv.Hub())
	// No responder: the command is delivered but GDB never answers.
	ctx, cancel := context.WithTimeout(context.Background(), 80*time.Millisecond)
	defer cancel()
	_, err := srv.Hub().Command(ctx, browser.id, "bt")
	if !errors.Is(err, ErrCommandTimeout) {
		t.Fatalf("expected ErrCommandTimeout, got %v", err)
	}
}

func TestHubDisconnectRemovesSession(t *testing.T) {
	srv := newTestServer(t, nil)
	httpServer := httptest.NewServer(srv.HTTPHandler())
	defer httpServer.Close()
	browser := connectFakeBrowser(t, httpServer.URL, srv.Hub())
	_ = browser.conn.Close()
	deadline := time.Now().Add(2 * time.Second)
	for {
		if _, ok := srv.Hub().Get(browser.id); !ok {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("session was not removed after disconnect")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func startMCPClient(t *testing.T, c *client.Client) *client.Client {
	t.Helper()
	t.Cleanup(func() { _ = c.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := c.Start(ctx); err != nil {
		t.Fatalf("start MCP client: %v", err)
	}
	initRequest := mcp.InitializeRequest{}
	initRequest.Params.ProtocolVersion = mcp.LATEST_PROTOCOL_VERSION
	initRequest.Params.ClientInfo = mcp.Implementation{Name: "webgdb-test", Version: "0.1.0"}
	if _, err := c.Initialize(ctx, initRequest); err != nil {
		t.Fatalf("initialize MCP client: %v", err)
	}
	return c
}

func newMCPClient(t *testing.T, srv *Server) *client.Client {
	t.Helper()
	httpServer := httptest.NewTLSServer(srv.MCPHandler())
	t.Cleanup(httpServer.Close)
	c, err := client.NewStreamableHttpClient(
		httpServer.URL+"/mcp",
		transport.WithHTTPBasicClient(httpServer.Client()),
	)
	if err != nil {
		t.Fatalf("new MCP client: %v", err)
	}
	return startMCPClient(t, c)
}

func TestMCPOnHTTPBehindProxy(t *testing.T) {
	srv := newTestServer(t, func(cfg *Config) {
		cfg.MCPOnHTTP = true
		cfg.PublicMCPURL = "https://gdb.example.com/mcp"
	})
	httpServer := httptest.NewServer(srv.HTTPHandler())
	defer httpServer.Close()

	response, err := httpServer.Client().Get(httpServer.URL + "/api/session-bridge")
	if err != nil {
		t.Fatalf("GET session bridge config: %v", err)
	}
	defer response.Body.Close()
	var bridgeConfig struct {
		Enabled bool   `json:"enabled"`
		MCPURL  string `json:"mcpUrl"`
	}
	if err := json.NewDecoder(response.Body).Decode(&bridgeConfig); err != nil {
		t.Fatalf("decode session bridge config: %v", err)
	}
	if !bridgeConfig.Enabled || bridgeConfig.MCPURL != "https://gdb.example.com/mcp" {
		t.Fatalf("unexpected bridge config: %+v", bridgeConfig)
	}

	c, err := client.NewStreamableHttpClient(httpServer.URL + "/mcp")
	if err != nil {
		t.Fatalf("new plain HTTP MCP client: %v", err)
	}
	c = startMCPClient(t, c)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	tools, err := c.ListTools(ctx, mcp.ListToolsRequest{})
	if err != nil {
		t.Fatalf("list tools over plain HTTP MCP: %v", err)
	}
	if len(tools.Tools) == 0 {
		t.Fatal("plain HTTP MCP backend returned no tools")
	}

	if _, err := New(Config{
		Root:      t.TempDir(),
		HTTPAddr:  ":0",
		MCPOnHTTP: true,
		Logger:    quietLogger(),
	}); err == nil {
		t.Fatal("expected MCPOnHTTP without HTTPSAddr/PublicMCPURL to fail validation")
	}
}

func callTool(t *testing.T, c *client.Client, name string, arguments map[string]any) *mcp.CallToolResult {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	request := mcp.CallToolRequest{}
	request.Params.Name = name
	request.Params.Arguments = arguments
	result, err := c.CallTool(ctx, request)
	if err != nil {
		t.Fatalf("call tool %s: %v", name, err)
	}
	return result
}

func resultText(t *testing.T, result *mcp.CallToolResult) string {
	t.Helper()
	if len(result.Content) == 0 {
		t.Fatal("tool result has no content")
	}
	text, ok := result.Content[0].(mcp.TextContent)
	if !ok {
		t.Fatalf("tool result content is %T", result.Content[0])
	}
	return text.Text
}

func TestMCPToolsDriveBrowserSession(t *testing.T) {
	srv := newTestServer(t, nil)
	httpServer := httptest.NewServer(srv.HTTPHandler())
	defer httpServer.Close()
	browser := connectFakeBrowser(t, httpServer.URL, srv.Hub())
	browser.serve(func(command string) (string, error) {
		if command == "fail" {
			return "", errors.New("GDB says no")
		}
		return "output:" + command, nil
	})
	c := newMCPClient(t, srv)

	tools, err := c.ListTools(context.Background(), mcp.ListToolsRequest{})
	if err != nil {
		t.Fatalf("list tools: %v", err)
	}
	names := make(map[string]bool)
	for _, tool := range tools.Tools {
		names[tool.Name] = true
	}
	if names["debugger_list_sessions"] {
		t.Fatal("debugger_list_sessions must not be exposed; session UUIDs are user-supplied capabilities")
	}
	for _, name := range []string{"debugger_session_info", "debugger_command"} {
		if !names[name] {
			t.Fatalf("missing tool %s (have %v)", name, names)
		}
	}

	info := callTool(t, c, "debugger_session_info", map[string]any{"session_id": browser.id})
	if info.IsError {
		t.Fatalf("info error: %s", resultText(t, info))
	}
	var infoPayload SessionInfo
	if err := json.Unmarshal([]byte(resultText(t, info)), &infoPayload); err != nil {
		t.Fatalf("decode session info: %v", err)
	}
	if infoPayload.SessionID != browser.id || !infoPayload.Ready {
		t.Fatalf("unexpected session info: %+v", infoPayload)
	}
	var infoState BrowserState
	if err := json.Unmarshal(infoPayload.State, &infoState); err != nil {
		t.Fatalf("decode session state: %v", err)
	}
	if !infoState.GDBReady || infoState.TargetMode != "coredump" {
		t.Fatalf("state was not passed through: %s", infoPayload.State)
	}

	command := callTool(t, c, "debugger_command", map[string]any{
		"session_id": browser.id,
		"command":    "bt",
	})
	if command.IsError {
		t.Fatalf("command error: %s", resultText(t, command))
	}
	if got := resultText(t, command); got != "output:bt" {
		t.Fatalf("unexpected command output %q", got)
	}

	failed := callTool(t, c, "debugger_command", map[string]any{
		"session_id": browser.id,
		"command":    "fail",
	})
	if !failed.IsError || !strings.Contains(resultText(t, failed), "GDB says no") {
		t.Fatalf("unexpected failed command result: %v / %s", failed.IsError, resultText(t, failed))
	}

	multiline := callTool(t, c, "debugger_command", map[string]any{
		"session_id": browser.id,
		"command":    "bt\ninfo registers",
	})
	if !multiline.IsError || !strings.Contains(resultText(t, multiline), "one GDB command") {
		t.Fatalf("unexpected multiline result: %v / %s", multiline.IsError, resultText(t, multiline))
	}

	missing := callTool(t, c, "debugger_command", map[string]any{
		"session_id": "00000000-0000-0000-0000-000000000000",
		"command":    "bt",
	})
	missingText := resultText(t, missing)
	if !missing.IsError ||
		!strings.Contains(missingText, "no debug session") ||
		strings.Contains(missingText, browser.id) ||
		strings.Contains(missingText, "active sessions") {
		t.Fatalf("unexpected missing session result: %v / %s", missing.IsError, missingText)
	}
}

func TestMCPBearerToken(t *testing.T) {
	srv := newTestServer(t, func(cfg *Config) {
		cfg.MCPToken = "s3cret"
	})
	httpServer := httptest.NewTLSServer(srv.MCPHandler())
	defer httpServer.Close()
	response, err := httpServer.Client().Post(
		httpServer.URL+"/mcp",
		"application/json",
		strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`),
	)
	if err != nil {
		t.Fatalf("POST /mcp: %v", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", response.StatusCode)
	}
}

func TestGeneratedTLSMaterial(t *testing.T) {
	root := t.TempDir()
	tlsDir := filepath.Join(t.TempDir(), "tls")
	cfg := Config{
		Root:      root,
		HTTPSAddr: "127.0.0.1:0",
		TLSDir:    tlsDir,
		Logger:    quietLogger(),
	}
	srv, err := New(cfg)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if srv.CAPath() == "" {
		t.Fatal("generated server has no CA path")
	}
	caPEM, err := os.ReadFile(filepath.Join(tlsDir, caCertFile))
	if err != nil {
		t.Fatalf("read CA: %v", err)
	}
	block, _ := pem.Decode(caPEM)
	if block == nil {
		t.Fatal("CA is not PEM")
	}
	ca, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		t.Fatalf("parse CA: %v", err)
	}
	if !ca.IsCA {
		t.Fatal("generated CA is not marked as a CA")
	}
	if len(srv.tls.cert.Certificate) == 0 {
		t.Fatal("server certificate is empty")
	}
	leaf, err := x509.ParseCertificate(srv.tls.cert.Certificate[0])
	if err != nil {
		t.Fatalf("parse leaf: %v", err)
	}
	if err := leaf.CheckSignatureFrom(ca); err != nil {
		t.Fatalf("leaf is not signed by generated CA: %v", err)
	}
	if leaf.VerifyHostname("localhost") != nil || leaf.VerifyHostname("127.0.0.1") != nil {
		t.Fatalf("generated leaf SANs do not cover localhost and 127.0.0.1: %+v", leaf.DNSNames)
	}

	if _, err := New(cfg); err != nil {
		t.Fatalf("reload generated TLS material: %v", err)
	}
}

func TestStaticHandler(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "web"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "web", "debugger.html"), []byte("debugger"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "secret.txt"), []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	srv := newTestServer(t, func(cfg *Config) { cfg.Root = root })
	httpServer := httptest.NewServer(srv.HTTPHandler())
	defer httpServer.Close()

	client := httpServer.Client()
	client.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}
	response, err := client.Get(httpServer.URL + "/web/debugger.html")
	if err != nil {
		t.Fatalf("GET debugger: %v", err)
	}
	body, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if response.StatusCode != http.StatusOK || string(body) != "debugger" {
		t.Fatalf("unexpected debugger response: %d %q", response.StatusCode, body)
	}

	for _, path := range []string{"/secret.txt", "/web/../secret.txt", "/.git/config"} {
		response, err := client.Get(httpServer.URL + path)
		if err != nil {
			t.Fatalf("GET %s: %v", path, err)
		}
		response.Body.Close()
		if response.StatusCode == http.StatusOK {
			t.Fatalf("GET %s unexpectedly succeeded", path)
		}
	}

	response, err = client.Get(httpServer.URL + "/")
	if err != nil {
		t.Fatalf("GET /: %v", err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusFound || response.Header.Get("Location") != "/web/debugger.html" {
		t.Fatalf("unexpected root redirect: %d %s", response.StatusCode, response.Header.Get("Location"))
	}
}

func TestBasePathDeployment(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "web"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "web", "debugger.html"), []byte("debugger"), 0o644); err != nil {
		t.Fatal(err)
	}
	srv := newTestServer(t, func(cfg *Config) {
		cfg.Root = root
		cfg.BasePath = "/tools/gdb"
		cfg.MCPOnHTTP = true
		cfg.PublicMCPURL = "https://open.bouffalolab.com/tools/gdb/mcp"
	})
	httpServer := httptest.NewServer(srv.HTTPHandler())
	defer httpServer.Close()

	clientNoRedirect := httpServer.Client()
	clientNoRedirect.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}
	for _, path := range []string{"/tools/gdb/", "/tools/gdb/web/"} {
		response, err := clientNoRedirect.Get(httpServer.URL + path)
		if err != nil {
			t.Fatalf("GET %s: %v", path, err)
		}
		response.Body.Close()
		if response.StatusCode != http.StatusFound ||
			response.Header.Get("Location") != "/tools/gdb/web/debugger.html" {
			t.Fatalf("unexpected redirect for %s: %d %s", path, response.StatusCode, response.Header.Get("Location"))
		}
	}
	response, err := httpServer.Client().Get(httpServer.URL + "/tools/gdb/web/debugger.html")
	if err != nil {
		t.Fatalf("GET debugger: %v", err)
	}
	body, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if response.StatusCode != http.StatusOK || string(body) != "debugger" {
		t.Fatalf("unexpected debugger response: %d %q", response.StatusCode, body)
	}
	response, err = httpServer.Client().Get(httpServer.URL + "/api/session-bridge")
	if err != nil {
		t.Fatalf("GET root bridge config: %v", err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusNotFound {
		t.Fatalf("root bridge config should be outside base path, got %d", response.StatusCode)
	}

	response, err = httpServer.Client().Get(httpServer.URL + "/tools/gdb/api/session-bridge")
	if err != nil {
		t.Fatalf("GET bridge config: %v", err)
	}
	defer response.Body.Close()
	var bridgeConfig struct {
		Enabled bool   `json:"enabled"`
		MCPURL  string `json:"mcpUrl"`
	}
	if err := json.NewDecoder(response.Body).Decode(&bridgeConfig); err != nil {
		t.Fatalf("decode bridge config: %v", err)
	}
	if !bridgeConfig.Enabled || bridgeConfig.MCPURL != "https://open.bouffalolab.com/tools/gdb/mcp" {
		t.Fatalf("unexpected base-path bridge config: %+v", bridgeConfig)
	}

	c, err := client.NewStreamableHttpClient(httpServer.URL + "/tools/gdb/mcp")
	if err != nil {
		t.Fatalf("new base-path MCP client: %v", err)
	}
	c = startMCPClient(t, c)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	tools, err := c.ListTools(ctx, mcp.ListToolsRequest{})
	if err != nil {
		t.Fatalf("list tools below base path: %v", err)
	}
	if len(tools.Tools) == 0 {
		t.Fatal("base-path MCP backend returned no tools")
	}
}

func TestPublicMCPURL(t *testing.T) {
	srv, err := New(Config{
		Root:         t.TempDir(),
		HTTPAddr:     ":8080",
		HTTPSAddr:    ":8443",
		TLSDir:       filepath.Join(t.TempDir(), "tls"),
		Logger:       quietLogger(),
		PublicMCPURL: "https://debug.example.com",
	})
	if err != nil {
		t.Fatal(err)
	}
	if got := srv.publicMCPURL(&http.Request{Host: "192.0.2.10:8080"}); got != "https://debug.example.com/mcp" {
		t.Fatalf("unexpected public URL %q", got)
	}
	srv.cfg.PublicMCPURL = ""
	if got := srv.publicMCPURL(&http.Request{Host: "192.0.2.10:8080"}); got != "https://192.0.2.10:8443/mcp" {
		t.Fatalf("unexpected derived URL %q", got)
	}
	srv.cfg.BasePath = "/tools/gdb"
	if got := srv.publicMCPURL(&http.Request{Host: "192.0.2.10:8080"}); got != "https://192.0.2.10:8443/tools/gdb/mcp" {
		t.Fatalf("unexpected base-path URL %q", got)
	}
}
