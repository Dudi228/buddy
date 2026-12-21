//go:build groq_smoke

package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestGroqElectronWebMOpusSmoke(t *testing.T) {
	key := os.Getenv("GROQ_API_KEY")
	if key == "" {
		t.Skip("set GROQ_API_KEY explicitly to opt in")
	}
	fixture := filepath.Join("testdata", "electron-synthetic.webm")
	audio, err := os.ReadFile(fixture)
	if err != nil {
		t.Fatalf("missing Electron MediaRecorder fixture %s: capture it with the documented command; no converted audio is accepted: %v", fixture, err)
	}
	if len(audio) < 4 || string(audio[:4]) != "\x1a\x45\xdf\xa3" {
		t.Fatalf("fixture is not a WebM container")
	}
	groq := NewGroq(key)
	transcript, err := groq.Transcribe(context.Background(), audio)
	if err != nil {
		t.Fatal(err)
	}
	lowerTranscript := strings.ToLower(transcript)
	if !strings.Contains(lowerTranscript, "guitar") && !strings.Contains(lowerTranscript, "play") {
		t.Fatalf("transcript did not contain an expected phrase word")
	}
	if _, err := groq.Reply(context.Background(), nil, transcript, DifficultySimple, PartnerBuddy); err != nil {
		t.Fatal(err)
	}
}

func TestGroqPartialWebMSmoke(t *testing.T) {
	key := os.Getenv("GROQ_API_KEY")
	if key == "" {
		t.Skip("set GROQ_API_KEY explicitly to opt in")
	}
	fixture := filepath.Join("testdata", "electron-synthetic.webm")
	audio, err := os.ReadFile(fixture)
	if err != nil {
		t.Fatalf("missing Electron MediaRecorder fixture %s: %v", fixture, err)
	}
	partial := audio[:len(audio)*2/3]
	normalized, err := normalizeAudio(context.Background(), partial)
	if err != nil {
		t.Fatal(err)
	}
	transcript, err := NewGroq(key).Transcribe(context.Background(), normalized)
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(transcript) == "" {
		t.Fatal("normalized partial webm produced an empty transcript")
	}
}
