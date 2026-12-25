package webgdb

import (
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
)

var staticContentTypes = map[string]string{
	".html": "text/html; charset=utf-8",
	".js":   "text/javascript; charset=utf-8",
	".mjs":  "text/javascript; charset=utf-8",
	".css":  "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".wasm": "application/wasm",
	".map":  "application/json; charset=utf-8",
	".svg":  "image/svg+xml",
	".png":  "image/png",
	".elf":  "application/octet-stream",
	".gdb":  "text/plain; charset=utf-8",
	".log":  "text/plain; charset=utf-8",
	".txt":  "text/plain; charset=utf-8",
	".md":   "text/markdown; charset=utf-8",
}

// GDB's wasm payload changes only with a rebuild; cache both the raw and
// precompressed representations for 48 hours.
const wasmCacheControl = "public, max-age=172800"

// acceptsGzip reports whether the request accepts a gzip transfer encoding.
func acceptsGzip(r *http.Request) bool {
	var wildcard bool
	for _, part := range strings.Split(r.Header.Get("Accept-Encoding"), ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		fields := strings.Split(part, ";")
		encoding := strings.ToLower(strings.TrimSpace(fields[0]))
		q := 1.0
		for _, field := range fields[1:] {
			key, value, ok := strings.Cut(strings.TrimSpace(field), "=")
			if !ok || !strings.EqualFold(strings.TrimSpace(key), "q") {
				continue
			}
			if parsed, err := strconv.ParseFloat(strings.TrimSpace(value), 64); err == nil {
				q = parsed
			}
		}
		switch encoding {
		case "gzip", "x-gzip":
			return q > 0
		case "*":
			wildcard = q > 0
		}
	}
	return wildcard
}

// staticHandler serves the browser assets, LICENSE and the test fixtures. Only
// web/, dist/, test/ and LICENSE are exposed so repository metadata and local
// build trees are not reachable over HTTP.
func (s *Server) staticHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		requestPath := r.URL.Path
		if prefix := s.cfg.BasePath; prefix != "" {
			if !strings.HasPrefix(requestPath, prefix+"/") {
				http.NotFound(w, r)
				return
			}
			requestPath = strings.TrimPrefix(requestPath, prefix)
			if requestPath == "" {
				requestPath = "/"
			}
		}
		switch requestPath {
		case "/":
			http.Redirect(w, r, s.cfg.BasePath+"/web/debugger.html", http.StatusFound)
			return
		case "/web", "/web/":
			http.Redirect(w, r, s.cfg.BasePath+"/web/debugger.html", http.StatusFound)
			return
		case "/llm.txt":
			// Keep the file in web/ (alongside the other browser assets) while
			// exposing the conventional site-root URL for agents.
			requestPath = "/web/llm.txt"
		}
		if !strings.HasPrefix(requestPath, "/") {
			http.NotFound(w, r)
			return
		}
		trailingSlash := strings.HasSuffix(requestPath, "/")
		cleaned := path.Clean(requestPath)
		if cleaned == "." {
			cleaned = "/"
		}
		relative := strings.TrimPrefix(cleaned, "/")
		top, _, _ := strings.Cut(relative, "/")
		if top != "web" && top != "dist" && top != "test" && top != "LICENSE" {
			http.NotFound(w, r)
			return
		}
		if trailingSlash {
			relative = path.Join(relative, "index.html")
		}
		full := filepath.Join(s.cfg.Root, filepath.FromSlash(relative))
		if !pathWithin(filepath.Join(s.cfg.Root, top), full) {
			http.NotFound(w, r)
			return
		}
		file, err := os.Open(full)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		defer file.Close()
		info, err := file.Stat()
		if err != nil || info.IsDir() {
			http.NotFound(w, r)
			return
		}
		contentType := staticContentTypes[strings.ToLower(filepath.Ext(full))]
		if contentType == "" {
			contentType = mime.TypeByExtension(filepath.Ext(full))
		}
		if contentType != "" {
			w.Header().Set("Content-Type", contentType)
		}
		cacheControl := "no-cache"
		if strings.EqualFold(filepath.Ext(full), ".wasm") {
			cacheControl = wasmCacheControl
		}
		w.Header().Set("Cache-Control", cacheControl)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Vary", "Accept-Encoding")

		// Precompressed siblings (e.g. dist/gdb.wasm.gz) are sent with
		// Content-Encoding: gzip so the browser decompresses them
		// transparently and the server does not compress per request.
		if acceptsGzip(r) {
			if gz, err := os.Open(full + ".gz"); err == nil {
				defer gz.Close()
				if gzInfo, err := gz.Stat(); err == nil && gzInfo.Mode().IsRegular() {
					w.Header().Set("Content-Encoding", "gzip")
					http.ServeContent(w, r, info.Name(), gzInfo.ModTime(), gz)
					return
				}
			}
		}
		http.ServeContent(w, r, info.Name(), info.ModTime(), file)
	})
}

func pathWithin(base, target string) bool {
	relative, err := filepath.Rel(base, target)
	if err != nil {
		return false
	}
	return relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator))
}
