package webgdb

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/mark3labs/mcp-go/mcp"
	"github.com/mark3labs/mcp-go/server"
)

const mcpInstructions = `webgdb drives GDB that runs inside a user's browser.

Each browser page runs its own GDB console and can hold an ELF plus a coredump
snapshot. The agent's command is executed by the browser's GDB/MI3 console
interpreter; the WebSocket is only the MCP <-> MI3 bridge, never a GDB Remote
Serial Protocol transport. When the page connects to this server it receives a
UUID debug session id.

The UUID is a per-user capability. There is intentionally no tool to list or
discover sessions. Ask the user to open the browser's MCP 会话 window, click
允许 Agent 连接 if needed, and provide the UUID. Pass only that UUID as
session_id; do not guess UUIDs.

Typical flow:
1. Ask the user for the UUID shown in the browser's MCP 会话 window.
2. debugger_session_info(session_id) to confirm the ELF and coredump are loaded
3. debugger_command(session_id, "bt") and other ordinary GDB commands such as
   "info registers", "x/16wx $sp", "disassemble add_numbers"

Send one GDB command per call. A coredump target is a static snapshot: commands
that resume execution (run, continue, step, next) are not useful and may time
out. The browser user sees the same GDB console output produced by these tools.`

// newMCPHandler builds the Streamable HTTP MCP endpoint. allowedHosts is the
// DNS name / IP allowlist used by mcp-go's DNS-rebinding protection.
func newMCPHandler(hub *Hub, version string, token string, allowedHosts []string) http.Handler {
	mcpServer := server.NewMCPServer(
		"webgdb",
		version,
		server.WithInstructions(mcpInstructions),
		server.WithRecovery(),
	)

	mcpServer.AddTool(
		mcp.NewTool(
			"debugger_session_info",
			mcp.WithTitleAnnotation("Get browser debug session"),
			mcp.WithDescription(
				"Show the browser debug session for the user-provided UUID: connection state, "+
					"GDB readiness, the loaded ELF, the parsed coredump summary, and the current target.",
			),
			mcp.WithString("session_id",
				mcp.Required(),
				mcp.Description("Debug session UUID shown in the browser's MCP 会话 window."),
			),
			mcp.WithReadOnlyHintAnnotation(true),
			mcp.WithDestructiveHintAnnotation(false),
			mcp.WithIdempotentHintAnnotation(true),
			mcp.WithOpenWorldHintAnnotation(false),
		),
		func(ctx context.Context, request mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			sessionID, err := request.RequireString("session_id")
			if err != nil {
				return mcp.NewToolResultError(err.Error()), nil
			}
			return handleSessionInfo(hub, strings.TrimSpace(sessionID))
		},
	)

	mcpServer.AddTool(
		mcp.NewTool(
			"debugger_command",
			mcp.WithTitleAnnotation("Run GDB command"),
			mcp.WithDescription(
				"Run one GDB console command in the browser debug session identified by session_id "+
					"and return its output. Commands are ordinary GDB commands (bt, info registers, "+
					"x/16wx $sp, disassemble ...). Send one command per call; a newline is rejected. "+
					"Coredump targets are static snapshots, so run/continue/step usually fail or time out. "+
					"Use the UUID the user copied from the browser's MCP 会话 window.",
			),
			mcp.WithString("session_id",
				mcp.Required(),
				mcp.Description("Debug session UUID shown in the browser's MCP 会话 window."),
			),
			mcp.WithString("command",
				mcp.Required(),
				mcp.Description("One GDB console command without newlines, e.g. `bt` or `info registers`."),
			),
			mcp.WithNumber("timeout_seconds",
				mcp.Description("Seconds to wait for GDB to answer before reporting a timeout."),
				mcp.DefaultNumber(30),
				mcp.Min(1),
				mcp.Max(300),
			),
			mcp.WithReadOnlyHintAnnotation(false),
			mcp.WithDestructiveHintAnnotation(true),
			mcp.WithIdempotentHintAnnotation(false),
			mcp.WithOpenWorldHintAnnotation(false),
		),
		func(ctx context.Context, request mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			return handleCommand(ctx, hub, request)
		},
	)

	httpServer := server.NewStreamableHTTPServer(
		mcpServer,
		server.WithAllowedHosts(allowedHosts...),
		server.WithHeartbeatInterval(15*time.Second),
		server.WithMaxRequestBodyBytes(1<<20),
	)
	var handler http.Handler = httpServer
	if token != "" {
		handler = withBearerToken(handler, token)
	}
	return handler
}

func handleSessionInfo(hub *Hub, sessionID string) (*mcp.CallToolResult, error) {
	if sessionID == "" {
		return mcp.NewToolResultError("session_id must not be empty"), nil
	}
	info, ok := hub.Get(sessionID)
	if !ok {
		return mcp.NewToolResultError(hub.notFoundError(sessionID).Error()), nil
	}
	return jsonToolResult(info)
}

func handleCommand(ctx context.Context, hub *Hub, request mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	sessionID, err := request.RequireString("session_id")
	if err != nil {
		return mcp.NewToolResultError(err.Error()), nil
	}
	sessionID = strings.TrimSpace(sessionID)
	if sessionID == "" {
		return mcp.NewToolResultError("session_id must not be empty"), nil
	}
	command, err := request.RequireString("command")
	if err != nil {
		return mcp.NewToolResultError(err.Error()), nil
	}
	command = strings.TrimSpace(command)
	if err := validateGDBCommand(command); err != nil {
		return mcp.NewToolResultError(err.Error()), nil
	}
	timeoutSeconds := request.GetFloat("timeout_seconds", 30)
	if timeoutSeconds <= 0 {
		timeoutSeconds = 30
	}
	if timeoutSeconds > 300 {
		timeoutSeconds = 300
	}
	commandCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutSeconds*float64(time.Second)))
	defer cancel()

	result, err := hub.Command(commandCtx, sessionID, command)
	if err != nil {
		if errors.Is(err, ErrCommandTimeout) {
			return mcp.NewToolResultError(fmt.Sprintf(
				"GDB did not finish within %gs. The command may still be pending in the browser context. "+
					"For a coredump snapshot, avoid commands that resume the target (run/continue/step).",
				timeoutSeconds,
			)), nil
		}
		return mcp.NewToolResultError(err.Error()), nil
	}
	output := result.Output
	if output == "" {
		output = "(no output)"
	}
	return mcp.NewToolResultText(output), nil
}

func validateGDBCommand(command string) error {
	switch {
	case command == "":
		return fmt.Errorf("command must not be empty")
	case len(command) > 8192:
		return fmt.Errorf("command is too long (limit 8192 bytes)")
	case strings.ContainsAny(command, "\r\n\x00"):
		return fmt.Errorf("send one GDB command per call (the command contains a newline or NUL byte)")
	default:
		return nil
	}
}

func jsonToolResult(value any) (*mcp.CallToolResult, error) {
	data, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return nil, err
	}
	return mcp.NewToolResultText(string(data)), nil
}

func withBearerToken(next http.Handler, token string) http.Handler {
	expected := []byte("Bearer " + token)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		actual := []byte(r.Header.Get("Authorization"))
		if len(actual) != len(expected) || subtle.ConstantTimeCompare(actual, expected) != 1 {
			w.Header().Set("WWW-Authenticate", `Bearer realm="webgdb"`)
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		next.ServeHTTP(w, r)
	})
}
