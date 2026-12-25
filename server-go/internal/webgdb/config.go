package webgdb

import (
	"fmt"
	"log/slog"
	"net"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
)

const (
	Version = "0.1.0"
)

// Config is the runtime configuration of the Go webgdb server.
type Config struct {
	Root         string
	HTTPAddr     string
	HTTPSAddr    string
	BasePath     string
	MCPOnHTTP    bool
	TLSCertFile  string
	TLSKeyFile   string
	TLSDir       string
	TLSHosts     []string
	MCPToken     string
	PublicMCPURL string
	MCPPath      string
	Logger       *slog.Logger
	Version      string
}

func (c *Config) applyDefaults() {
	if c.Root == "" {
		c.Root = "."
	}
	if c.MCPPath == "" {
		c.MCPPath = "/mcp"
	}
	if c.Logger == nil {
		c.Logger = slog.Default()
	}
	if c.Version == "" {
		c.Version = Version
	}
}

func (c *Config) validate() error {
	if c.HTTPAddr == "" && c.HTTPSAddr == "" {
		return fmt.Errorf("at least one of HTTPAddr or HTTPSAddr must be set")
	}
	absRoot, err := filepath.Abs(c.Root)
	if err != nil {
		return fmt.Errorf("resolve root %q: %w", c.Root, err)
	}
	info, err := os.Stat(absRoot)
	if err != nil {
		return fmt.Errorf("root %q: %w", c.Root, err)
	}
	if !info.IsDir() {
		return fmt.Errorf("root %q is not a directory", c.Root)
	}
	c.Root = absRoot
	if c.BasePath != "" {
		c.BasePath = "/" + strings.Trim(c.BasePath, "/")
		if c.BasePath == "/" {
			c.BasePath = ""
		}
		if c.BasePath != "" && path.Clean(c.BasePath) != c.BasePath {
			return fmt.Errorf("BasePath must be a clean absolute path (got %q)", c.BasePath)
		}
	}
	if c.TLSDir == "" {
		c.TLSDir = filepath.Join(c.Root, ".webgdb", "tls")
	} else if !filepath.IsAbs(c.TLSDir) {
		absTLS, err := filepath.Abs(c.TLSDir)
		if err != nil {
			return fmt.Errorf("resolve TLSDir %q: %w", c.TLSDir, err)
		}
		c.TLSDir = absTLS
	}

	if c.MCPPath != "/" {
		c.MCPPath = "/" + strings.Trim(c.MCPPath, "/")
	}
	if !strings.HasPrefix(c.MCPPath, "/") {
		c.MCPPath = "/" + c.MCPPath
	}
	if path.Clean(c.MCPPath) != c.MCPPath || c.MCPPath == "/" {
		return fmt.Errorf("MCPPath must be a clean absolute path other than / (got %q)", c.MCPPath)
	}
	if (c.TLSCertFile == "") != (c.TLSKeyFile == "") {
		return fmt.Errorf("TLSCertFile and TLSKeyFile must be provided together")
	}
	if c.MCPOnHTTP && c.HTTPSAddr == "" && c.PublicMCPURL == "" {
		return fmt.Errorf("MCPOnHTTP requires PublicMCPURL when the HTTPS listener is disabled")
	}
	if c.MCPOnHTTP && c.HTTPAddr == "" {
		return fmt.Errorf("MCPOnHTTP requires HTTPAddr")
	}
	if c.PublicMCPURL != "" {
		parsed, err := url.Parse(c.PublicMCPURL)
		if err != nil {
			return fmt.Errorf("PublicMCPURL: %w", err)
		}
		if parsed.Scheme != "https" || parsed.Host == "" {
			return fmt.Errorf("PublicMCPURL must be an absolute https URL, got %q", c.PublicMCPURL)
		}
		if parsed.Path == "" || parsed.Path == "/" {
			parsed.Path = c.BasePath + c.MCPPath
		} else if c.BasePath != "" && strings.TrimRight(parsed.Path, "/") == c.BasePath {
			parsed.Path = c.BasePath + c.MCPPath
		}
		parsed.RawQuery = ""
		parsed.Fragment = ""
		c.PublicMCPURL = strings.TrimRight(parsed.String(), "/")
	}
	if c.HTTPSAddr != "" && c.TLSKeyFile != "" {
		if _, err := os.Stat(c.TLSCertFile); err != nil {
			return fmt.Errorf("TLS certificate %q: %w", c.TLSCertFile, err)
		}
		if _, err := os.Stat(c.TLSKeyFile); err != nil {
			return fmt.Errorf("TLS key %q: %w", c.TLSKeyFile, err)
		}
	}
	if c.MCPToken != "" {
		// The token is optional. No validation beyond rejecting whitespace-only
		// values, which would be confusing in an Authorization header.
		if strings.TrimSpace(c.MCPToken) == "" {
			return fmt.Errorf("MCPToken must not be whitespace-only")
		}
	}
	return nil
}

func addrPort(address string) string {
	_, port, err := net.SplitHostPort(address)
	if err != nil {
		return ""
	}
	return port
}

func hostFromAddress(address string) string {
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return ""
	}
	return host
}

// mcpEndpointPath returns the MCP endpoint path below the configured base
// path. The base path is empty for a root deployment.
func (c Config) mcpEndpointPath() string {
	return c.BasePath + c.MCPPath
}
