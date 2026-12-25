package webgdb

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"sort"
	"strings"
	"time"
)

// Server is the Go webgdb server: it serves the browser debugger, the browser
// WebSocket bridge, and the MCP endpoint over HTTPS.
type Server struct {
	cfg Config
	log *slog.Logger
	hub *Hub
	tls *tlsMaterial

	mcpHandler   http.Handler
	httpHandler  http.Handler
	httpsHandler http.Handler

	httpServer  *http.Server
	httpsServer *http.Server
}

// New validates cfg and builds the handlers. TLS material is loaded or
// generated here so configuration errors are reported before serving.
func New(cfg Config) (*Server, error) {
	cfg.applyDefaults()
	if err := cfg.validate(); err != nil {
		return nil, err
	}
	s := &Server{
		cfg: cfg,
		log: cfg.Logger,
		hub: NewHub(cfg.Logger),
	}

	if cfg.HTTPSAddr != "" {
		material, err := loadOrCreateTLSMaterial(cfg)
		if err != nil {
			return nil, err
		}
		s.tls = material
	}

	allowed := allowedHostSet(cfg, s.tls)
	s.mcpHandler = newMCPHandler(s.hub, cfg.Version, cfg.MCPToken, allowed)
	s.httpHandler = s.newHTTPHandler()
	s.httpsHandler = s.newHTTPSHandler()
	return s, nil
}

func allowedHostSet(cfg Config, material *tlsMaterial) []string {
	set := make(map[string]struct{})
	add := func(host string) {
		host = strings.TrimSpace(strings.ToLower(host))
		if host != "" {
			set[host] = struct{}{}
		}
	}
	dnsNames, ips := gatherTLSHosts(cfg)
	for _, name := range dnsNames {
		add(name)
	}
	for _, ip := range ips {
		add(ip.String())
	}
	if material != nil {
		for _, host := range material.hosts {
			add(host)
		}
	}
	hosts := make([]string, 0, len(set))
	for host := range set {
		hosts = append(hosts, host)
	}
	sort.Strings(hosts)
	return hosts
}

func (s *Server) newHTTPHandler() http.Handler {
	mux := http.NewServeMux()
	prefix := s.cfg.BasePath
	mux.HandleFunc("GET "+prefix+"/healthz", s.handleHealth)
	mux.HandleFunc("GET "+prefix+"/api/session-bridge", s.handleBridgeConfig)
	mux.HandleFunc(prefix+"/ws/session", s.hub.ServeWS)
	if s.cfg.MCPOnHTTP {
		mux.Handle(s.cfg.mcpEndpointPath(), s.mcpHandler)
	}
	mux.Handle(prefix+"/", s.staticHandler())
	if prefix != "" {
		mux.HandleFunc("GET "+prefix, func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, prefix+"/", http.StatusFound)
		})
	}
	return mux
}

func (s *Server) newHTTPSHandler() http.Handler {
	mux := http.NewServeMux()
	mux.Handle(s.cfg.mcpEndpointPath(), s.mcpHandler)
	mux.HandleFunc("GET "+s.cfg.BasePath+"/healthz", s.handleHealth)
	return mux
}

// HTTPHandler exposes the browser/HTTP handler for embedding and tests.
func (s *Server) HTTPHandler() http.Handler { return s.httpHandler }

// HTTPSHandler exposes the MCP/HTTPS handler for embedding and tests.
func (s *Server) HTTPSHandler() http.Handler { return s.httpsHandler }

// MCPHandler exposes the raw Streamable HTTP MCP handler.
func (s *Server) MCPHandler() http.Handler { return s.mcpHandler }

// Hub returns the browser session registry.
func (s *Server) Hub() *Hub { return s.hub }

// CAPath returns the local CA certificate path used by generated TLS
// material, or an empty string for a custom certificate or disabled HTTPS.
func (s *Server) CAPath() string {
	if s.tls == nil {
		return ""
	}
	return s.tls.caPath
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	payload := map[string]any{
		"ok":       true,
		"sessions": len(s.hub.List()),
	}
	if mcpURL := s.publicMCPURL(r); mcpURL != "" {
		payload["mcpUrl"] = mcpURL
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(payload)
}

func (s *Server) handleBridgeConfig(w http.ResponseWriter, r *http.Request) {
	mcpURL := s.publicMCPURL(r)
	enabled := (s.cfg.HTTPSAddr != "" || s.cfg.MCPOnHTTP) && mcpURL != ""
	payload := struct {
		Enabled      bool   `json:"enabled"`
		Protocol     int    `json:"protocol"`
		WebsocketURL string `json:"websocketUrl"`
		MCPURL       string `json:"mcpUrl,omitempty"`
	}{
		Enabled:      enabled,
		Protocol:     ProtocolVersion,
		WebsocketURL: "/ws/session",
		MCPURL:       mcpURL,
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(payload)
}

func (s *Server) publicMCPURL(r *http.Request) string {
	if s.cfg.PublicMCPURL != "" {
		return s.cfg.PublicMCPURL
	}
	if s.cfg.HTTPSAddr == "" {
		return ""
	}
	hostname := r.Host
	if host, _, err := net.SplitHostPort(r.Host); err == nil {
		hostname = host
	} else {
		hostname = strings.Trim(r.Host, "[]")
	}
	if hostname == "" {
		hostname = "localhost"
	}
	port := addrPort(s.cfg.HTTPSAddr)
	authority := hostname
	if port != "" && port != "443" {
		authority = net.JoinHostPort(hostname, port)
	} else if strings.Contains(hostname, ":") {
		authority = "[" + hostname + "]"
	}
	return "https://" + authority + s.cfg.mcpEndpointPath()
}

type serveTarget struct {
	name string
	srv  *http.Server
	tls  bool
}

// Run starts every enabled listener and blocks until ctx is cancelled or a
// listener fails. It then shuts the listeners down and disconnects browser
// sessions.
func (s *Server) Run(ctx context.Context) error {
	targets := make([]serveTarget, 0, 2)
	if s.cfg.HTTPAddr != "" {
		s.httpServer = &http.Server{
			Addr:              s.cfg.HTTPAddr,
			Handler:           s.httpHandler,
			ReadHeaderTimeout: 10 * time.Second,
			IdleTimeout:       120 * time.Second,
			MaxHeaderBytes:    1 << 20,
		}
		targets = append(targets, serveTarget{name: "http", srv: s.httpServer})
		s.log.Info("browser UI listening", "url", displayURL(s.cfg.HTTPAddr, "http", s.cfg.BasePath+"/"))
		s.log.Info("browser session bridge", "url", displayURL(s.cfg.HTTPAddr, "ws", s.cfg.BasePath+"/ws/session"))
		if s.cfg.MCPOnHTTP {
			mcpURL := s.cfg.PublicMCPURL
			if mcpURL == "" {
				mcpURL = displayURL(s.cfg.HTTPAddr, "http", s.cfg.mcpEndpointPath())
			}
			s.log.Info("MCP endpoint mounted on HTTP listener", "url", mcpURL, "auth", s.cfg.MCPToken != "")
			if s.cfg.MCPToken == "" {
				s.log.Warn("MCP is served over plain HTTP; terminate TLS in the reverse proxy and consider -mcp-token")
			}
		}
	}
	if s.cfg.HTTPSAddr != "" {
		s.httpsServer = &http.Server{
			Addr:              s.cfg.HTTPSAddr,
			Handler:           s.httpsHandler,
			ReadHeaderTimeout: 10 * time.Second,
			IdleTimeout:       120 * time.Second,
			MaxHeaderBytes:    1 << 20,
			TLSConfig: &tls.Config{
				MinVersion:   tls.VersionTLS12,
				Certificates: []tls.Certificate{s.tls.cert},
			},
		}
		targets = append(targets, serveTarget{name: "https", srv: s.httpsServer, tls: true})
		mcpURL := s.cfg.PublicMCPURL
		if mcpURL == "" {
			mcpURL = displayURL(s.cfg.HTTPSAddr, "https", s.cfg.mcpEndpointPath())
		}
		s.log.Info("MCP endpoint listening", "url", mcpURL, "auth", s.cfg.MCPToken != "")
		if s.tls != nil {
			s.log.Info("TLS material ready",
				"cert", s.tls.certPath,
				"key", s.tls.keyPath,
				"ca", s.tls.caPath,
				"generated", s.tls.generated,
			)
			if s.tls.caPath != "" {
				s.log.Info("trust this CA in Node-based MCP clients",
					"NODE_EXTRA_CA_CERTS", s.tls.caPath,
				)
			}
		}
	}
	errCh := make(chan error, len(targets))
	for _, target := range targets {
		target := target
		go func() {
			var err error
			if target.tls {
				err = target.srv.ListenAndServeTLS("", "")
			} else {
				err = target.srv.ListenAndServe()
			}
			if err != nil && !errors.Is(err, http.ErrServerClosed) {
				errCh <- fmt.Errorf("%s server: %w", target.name, err)
			}
		}()
	}

	var runErr error
	select {
	case <-ctx.Done():
	case runErr = <-errCh:
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for _, target := range targets {
		if err := target.srv.Shutdown(shutdownCtx); err != nil {
			_ = target.srv.Close()
		}
	}
	s.hub.CloseAll()
	return runErr
}

func displayURL(address, scheme, path string) string {
	host := hostFromAddress(address)
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "localhost"
	}
	port := addrPort(address)
	authority := host
	if strings.Contains(host, ":") {
		authority = "[" + host + "]"
	}
	if port != "" &&
		!((scheme == "http" && port == "80") || (scheme == "https" && port == "443") || (scheme == "ws" && port == "80")) {
		authority = net.JoinHostPort(host, port)
	}
	return scheme + "://" + authority + path
}
