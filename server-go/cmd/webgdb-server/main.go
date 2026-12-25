package main

import (
	"context"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/virusv/webgdb/server-go/internal/webgdb"
)

type stringList []string

func (s *stringList) String() string { return strings.Join(*s, ",") }

func (s *stringList) Set(value string) error {
	*s = append(*s, value)
	return nil
}

func main() {
	var tlsHosts stringList
	root := flag.String("root", ".", "repository root containing web/, dist/ and test/")
	httpAddr := flag.String("http", ":8080", "browser UI + session WebSocket address (empty disables)")
	httpsAddr := flag.String("https", ":8443", "MCP HTTPS address (empty disables)")
	basePath := flag.String("base-path", "", "URL path prefix when served under a subpath, e.g. /tools/gdb")
	mcpOnHTTP := flag.Bool("mcp-on-http", false, "also serve MCP on the HTTP listener (only behind a TLS-terminating reverse proxy)")
	tlsCert := flag.String("tls-cert", "", "custom TLS certificate file (requires -tls-key)")
	tlsKey := flag.String("tls-key", "", "custom TLS private key file (requires -tls-cert)")
	tlsDir := flag.String("tls-dir", "", "directory for the generated local CA and server certificate (default <root>/.webgdb/tls)")
	publicMCPURL := flag.String("public-mcp-url", "", "public MCP URL shown to browsers and clients (defaults to https://<request-host>:<https-port><base-path>/mcp)")
	mcpPath := flag.String("mcp-path", "/mcp", "MCP endpoint path on the HTTPS listener")
	mcpToken := flag.String("mcp-token", os.Getenv("WEBGDB_MCP_TOKEN"), "optional bearer token required by the MCP endpoint")
	logLevel := flag.String("log-level", "info", "log level: debug, info, warn or error")
	showVersion := flag.Bool("version", false, "print the version and exit")
	flag.Var(&tlsHosts, "tls-host", "extra DNS name or IP for the generated certificate (repeatable)")
	flag.Parse()

	if *showVersion {
		fmt.Println("webgdb-server", webgdb.Version)
		return
	}

	level := slog.LevelInfo
	switch strings.ToLower(strings.TrimSpace(*logLevel)) {
	case "debug":
		level = slog.LevelDebug
	case "info":
		level = slog.LevelInfo
	case "warn", "warning":
		level = slog.LevelWarn
	case "error":
		level = slog.LevelError
	default:
		fmt.Fprintf(os.Stderr, "invalid -log-level %q\n", *logLevel)
		os.Exit(2)
	}
	logger := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: level}))

	rootPath := *root
	if rootPath == "" {
		rootPath = "."
	}
	if rootPath == "." {
		// Convenient when invoked from server-go/ as well as from the
		// repository root.
		if _, err := os.Stat(filepath.Join(rootPath, "web", "debugger.html")); err != nil {
			if _, parentErr := os.Stat(filepath.Join("..", "web", "debugger.html")); parentErr == nil {
				rootPath = ".."
			}
		}
	}

	server, err := webgdb.New(webgdb.Config{
		Root:         rootPath,
		HTTPAddr:     *httpAddr,
		HTTPSAddr:    *httpsAddr,
		BasePath:     *basePath,
		MCPOnHTTP:    *mcpOnHTTP,
		TLSCertFile:  *tlsCert,
		TLSKeyFile:   *tlsKey,
		TLSDir:       *tlsDir,
		TLSHosts:     tlsHosts,
		MCPToken:     *mcpToken,
		PublicMCPURL: *publicMCPURL,
		MCPPath:      *mcpPath,
		Logger:       logger,
	})
	if err != nil {
		logger.Error("configuration error", "error", err)
		os.Exit(1)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := server.Run(ctx); err != nil {
		logger.Error("server stopped", "error", err)
		os.Exit(1)
	}
}
