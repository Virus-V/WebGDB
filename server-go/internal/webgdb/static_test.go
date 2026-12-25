package webgdb

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestStaticPrecompressedGzip(t *testing.T) {
	root := t.TempDir()
	dist := filepath.Join(root, "dist")
	if err := os.MkdirAll(dist, 0o755); err != nil {
		t.Fatal(err)
	}
	raw := []byte("uncompressed-wasm")
	gz := []byte("gzip-wasm")
	if err := os.WriteFile(filepath.Join(dist, "gdb.wasm"), raw, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dist, "gdb.wasm.gz"), gz, 0o644); err != nil {
		t.Fatal(err)
	}

	srv := newTestServer(t, func(cfg *Config) {
		cfg.Root = root
	})
	handler := srv.HTTPHandler()

	cases := []struct {
		name           string
		acceptEncoding string
		wantEncoding   string
		wantBody       []byte
	}{
		{"gzip", "gzip, deflate, br", "gzip", gz},
		{"wildcard", "*", "gzip", gz},
		{"no gzip", "br", "", raw},
		{"gzip explicitly disabled", "gzip;q=0, *;q=1", "", raw},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "/dist/gdb.wasm", nil)
			req.Header.Set("Accept-Encoding", tc.acceptEncoding)
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)

			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d, body = %q", rec.Code, rec.Body.String())
			}
			if got := rec.Header().Get("Content-Encoding"); got != tc.wantEncoding {
				t.Fatalf("Content-Encoding = %q, want %q", got, tc.wantEncoding)
			}
			if got := rec.Header().Get("Content-Type"); got != "application/wasm" {
				t.Fatalf("Content-Type = %q, want application/wasm", got)
			}
			if got := rec.Header().Get("Cache-Control"); got != "public, max-age=172800" {
				t.Fatalf("Cache-Control = %q, want public, max-age=172800", got)
			}
			if got := rec.Header().Get("Vary"); got != "Accept-Encoding" {
				t.Fatalf("Vary = %q, want Accept-Encoding", got)
			}
			if rec.Body.String() != string(tc.wantBody) {
				t.Fatalf("body = %q, want %q", rec.Body.String(), tc.wantBody)
			}
		})
	}

	req := httptest.NewRequest(http.MethodHead, "/dist/gdb.wasm", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("HEAD status = %d", rec.Code)
	}
	if got := rec.Header().Get("Content-Encoding"); got != "gzip" {
		t.Fatalf("HEAD Content-Encoding = %q, want gzip", got)
	}
	if rec.Body.Len() != 0 {
		t.Fatalf("HEAD body length = %d, want 0", rec.Body.Len())
	}
}

func TestStaticLicenseFile(t *testing.T) {
	root := t.TempDir()
	files := map[string]string{
		"LICENSE":   "BSD-3-Clause\n",
		"README.md": "not served\n",
	}
	for name, content := range files {
		full := filepath.Join(root, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	srv := newTestServer(t, func(cfg *Config) { cfg.Root = root })
	handler := srv.HTTPHandler()

	req := httptest.NewRequest(http.MethodGet, "/LICENSE", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /LICENSE: status = %d", rec.Code)
	}
	if rec.Body.String() != files["LICENSE"] {
		t.Fatalf("GET /LICENSE: body = %q, want %q", rec.Body.String(), files["LICENSE"])
	}

	for _, name := range []string{"README.md", ".git/config"} {
		req := httptest.NewRequest(http.MethodGet, "/"+name, nil)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code == http.StatusOK {
			t.Fatalf("GET /%s unexpectedly succeeded", name)
		}
	}
}

func TestStaticLLMTXT(t *testing.T) {
	root := t.TempDir()
	const content = "# WebGDB agent guide\n"
	if err := os.MkdirAll(filepath.Join(root, "web"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "web", "llm.txt"), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	// The handler must serve the copy in web/, not an unrelated root file.
	if err := os.WriteFile(filepath.Join(root, "llm.txt"), []byte("wrong file\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name     string
		basePath string
		path     string
		wantCode int
	}{
		{name: "root", path: "/llm.txt", wantCode: http.StatusOK},
		{name: "web", path: "/web/llm.txt", wantCode: http.StatusOK},
		{name: "base path", basePath: "/tools/gdb", path: "/tools/gdb/llm.txt", wantCode: http.StatusOK},
		{name: "base path web", basePath: "/tools/gdb", path: "/tools/gdb/web/llm.txt", wantCode: http.StatusOK},
		{name: "outside base path", basePath: "/tools/gdb", path: "/llm.txt", wantCode: http.StatusNotFound},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := newTestServer(t, func(cfg *Config) {
				cfg.Root = root
				cfg.BasePath = tc.basePath
			})
			req := httptest.NewRequest(http.MethodGet, tc.path, nil)
			rec := httptest.NewRecorder()
			srv.HTTPHandler().ServeHTTP(rec, req)

			if rec.Code != tc.wantCode {
				t.Fatalf("GET %s: status = %d, want %d", tc.path, rec.Code, tc.wantCode)
			}
			if tc.wantCode != http.StatusOK {
				return
			}
			if got := rec.Header().Get("Content-Type"); got != "text/plain; charset=utf-8" {
				t.Fatalf("GET %s: Content-Type = %q", tc.path, got)
			}
			if rec.Body.String() != content {
				t.Fatalf("GET %s: body = %q, want %q", tc.path, rec.Body.String(), content)
			}
		})
	}
}
