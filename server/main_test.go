package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeWebBuild(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "index.html"), []byte("<!doctype html><title>Buddy</title>"), 0o600); err != nil {
		t.Fatalf("write index.html: %v", err)
	}
	return dir
}

func TestHealthz(t *testing.T) {
	srv := httptest.NewServer(newMux(writeWebBuild(t)))
	defer srv.Close()

	resp, err := http.Get(srv.URL + "/healthz")
	if err != nil {
		t.Fatalf("GET /healthz: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want %d", resp.StatusCode, http.StatusOK)
	}
	if got := resp.Header.Get("Content-Type"); got != "application/json" {
		t.Errorf("Content-Type = %q, want application/json", got)
	}
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	if strings.TrimSpace(string(body)) != `{"status":"ok"}` {
		t.Errorf("body = %q, want {\"status\":\"ok\"} JSON", body)
	}
}

func TestHealthzRejectsOtherMethods(t *testing.T) {
	srv := httptest.NewServer(newMux(writeWebBuild(t)))
	defer srv.Close()

	resp, err := http.Post(srv.URL+"/healthz", "text/plain", strings.NewReader("x"))
	if err != nil {
		t.Fatalf("POST /healthz: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("status = %d, want %d", resp.StatusCode, http.StatusMethodNotAllowed)
	}
}

func TestServesExportedUIIndex(t *testing.T) {
	srv := httptest.NewServer(newMux(writeWebBuild(t)))
	defer srv.Close()

	resp, err := http.Get(srv.URL + "/")
	if err != nil {
		t.Fatalf("GET /: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want %d", resp.StatusCode, http.StatusOK)
	}
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	if !strings.Contains(string(body), "<title>Buddy</title>") {
		t.Errorf("body = %q, want exported index.html", body)
	}
}

func TestMissingStaticFileIs404(t *testing.T) {
	srv := httptest.NewServer(newMux(writeWebBuild(t)))
	defer srv.Close()

	resp, err := http.Get(srv.URL + "/missing.js")
	if err != nil {
		t.Fatalf("GET /missing.js: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("status = %d, want %d", resp.StatusCode, http.StatusNotFound)
	}
}

func TestMuxExposesTranscribeAndRepliesRoutes(t *testing.T) {
	mux := newMuxWithAI(writeWebBuild(t), &fakeAI{transcript: " hi ", reply: "there"})

	rr := httptest.NewRecorder()
	mux.ServeHTTP(rr, transcribeRequest(t, audioFixture(t, "electron-synthetic.webm")))
	if rr.Code != http.StatusOK || decodeBody(t, rr)["transcript"] != "hi" {
		t.Fatalf("POST /v1/transcribe status=%d body=%s", rr.Code, rr.Body.String())
	}

	rr = httptest.NewRecorder()
	mux.ServeHTTP(rr, replyRequest(t, `{"transcript":"hi","history":[]}`, "application/json"))
	if rr.Code != http.StatusOK || decodeBody(t, rr)["reply"] != "there" {
		t.Fatalf("POST /v1/replies status=%d body=%s", rr.Code, rr.Body.String())
	}

	for _, path := range []string{"/v1/transcribe", "/v1/replies"} {
		rr = httptest.NewRecorder()
		mux.ServeHTTP(rr, httptest.NewRequest(http.MethodGet, path, nil))
		if rr.Code != http.StatusMethodNotAllowed || rr.Header().Get("Allow") != http.MethodPost {
			t.Fatalf("GET %s status=%d allow=%q", path, rr.Code, rr.Header().Get("Allow"))
		}
	}

	rr = httptest.NewRecorder()
	mux.ServeHTTP(rr, httptest.NewRequest(http.MethodPost, "/v1/turns", strings.NewReader("x")))
	if rr.Code != http.StatusNotFound {
		t.Fatalf("legacy /v1/turns status=%d body=%s", rr.Code, rr.Body.String())
	}
}

func TestRunFailsWithoutWebBuild(t *testing.T) {
	err := run("127.0.0.1:0", t.TempDir())
	if err == nil {
		t.Fatal("run() = nil, want an error for a directory without index.html")
	}
	if !strings.Contains(err.Error(), "web build not found") {
		t.Errorf("run() error = %v, want a missing web build hint", err)
	}
}
