package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func testGroq(t *testing.T, handler http.Handler) *Groq {
	t.Helper()
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)
	return &Groq{apiKey: "dummy-key", baseURL: srv.URL + "/openai/v1", client: srv.Client(), deadline: time.Second}
}

func audioFixture(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile("testdata/" + path)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestDigitalSilenceSkipsGroq(t *testing.T) {
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("silent audio reached the provider")
	}))
	rr := httptest.NewRecorder()
	newTranscribeHandler(client).ServeHTTP(rr, transcribeRequest(t, audioFixture(t, "digital-silence.webm")))
	if rr.Code != 200 || !strings.Contains(rr.Body.String(), `"transcript":""`) {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
}

func TestGroqTranscribeContract(t *testing.T) {
	audio := audioFixture(t, "electron-synthetic.webm")
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/openai/v1/audio/transcriptions" || r.Header.Get("Authorization") != "Bearer dummy-key" {
			t.Errorf("request = %s %s auth=%q", r.Method, r.URL, r.Header.Get("Authorization"))
		}
		mediaType, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || mediaType != "multipart/form-data" {
			t.Fatalf("content type: %v", err)
		}
		form, err := multipart.NewReader(r.Body, params["boundary"]).ReadForm(1024)
		if err != nil {
			t.Fatal(err)
		}
		if string(form.File["file"][0].Header.Get("Content-Disposition")) == "" {
			t.Fatal("missing file disposition")
		}
		file, _ := form.File["file"][0].Open()
		defer file.Close()
		got, _ := io.ReadAll(file)
		if !bytes.Equal(got, audio) || form.File["file"][0].Filename != "turn.webm" {
			t.Errorf("file = %q name=%q", got, form.File["file"][0].Filename)
		}
		if v := form.Value["response_format"]; len(v) != 1 || v[0] != "verbose_json" {
			t.Errorf("response format = %v", v)
		}
		if form.Value["model"][0] != transcriptionModel {
			t.Errorf("model = %q", form.Value["model"][0])
		}
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"text":"hello"}`)
	}))
	got, err := client.Transcribe(context.Background(), audio)
	if err != nil || got != "hello" {
		t.Fatalf("Transcribe = %q, %v", got, err)
	}
}

func TestTurnGroqTranscriptionOutcome(t *testing.T) {
	for _, tc := range []struct {
		name, upstream string
		wantStatus     int
		wantTranscript string
	}{
		{"missing text", `{}`, 502, ""},
		{"null text", `{"text":null}`, 502, ""},
		{"empty text", `{"text":""}`, 200, ""},
		{"blank text", `{"text":"  "}`, 200, ""},
		{"no speech in any segment", `{"text":"Thank you","segments":[{"no_speech_prob":0.94},{"no_speech_prob":0.89}]}`, 200, ""},
		{"spoken short phrase", `{"text":"Thank you","segments":[{"no_speech_prob":0.98},{"no_speech_prob":0.02}]}`, 200, "Thank you"},
		{"unknown confidence", `{"text":"Thank you","segments":[{}]}`, 200, "Thank you"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/openai/v1/audio/transcriptions" {
					io.WriteString(w, tc.upstream)
					return
				}
				t.Errorf("unexpected chat call %s", r.URL.Path)
			}))
			rr := httptest.NewRecorder()
			newTranscribeHandler(client).ServeHTTP(rr, transcribeRequest(t, audioFixture(t, "electron-synthetic.webm")))
			if rr.Code != tc.wantStatus {
				t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
			}
			if tc.wantStatus == 200 {
				var got struct {
					Transcript string `json:"transcript"`
				}
				json.Unmarshal(rr.Body.Bytes(), &got)
				if got.Transcript != tc.wantTranscript {
					t.Fatalf("transcript=%q want %q", got.Transcript, tc.wantTranscript)
				}
			}
		})
	}
}

func TestGroqReplyContract(t *testing.T) {
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/openai/v1/chat/completions" {
			t.Errorf("path = %q", r.URL.Path)
		}
		var payload struct {
			Model    string `json:"model"`
			Messages []struct {
				Role    string `json:"role"`
				Content string `json:"content"`
			} `json:"messages"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Fatal(err)
		}
		if payload.Model != chatModel || len(payload.Messages) != 4 {
			t.Errorf("payload = %+v", payload)
		}
		wantRoles := []string{"system", "user", "assistant", "user"}
		for i, want := range wantRoles {
			if payload.Messages[i].Role != want {
				t.Errorf("role %d = %q", i, payload.Messages[i].Role)
			}
		}
		if payload.Messages[0].Content != replySystemPrompt(DifficultySimple, PartnerBuddy) {
			t.Errorf("system prompt = %q", payload.Messages[0].Content)
		}
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"choices":[{"message":{"content":"Nice!"}}]}`)
	}))
	got, err := client.Reply(context.Background(), []DialogueMessage{{Role: "user", Text: "I cook."}, {Role: "buddy", Text: "What do you cook?"}}, "Pasta.", DifficultySimple, PartnerBuddy)
	if err != nil || got != "Nice!" {
		t.Fatalf("Reply = %q, %v", got, err)
	}
}

func TestGroqReplyPromptsByDifficulty(t *testing.T) {
	prompts := map[SpeechDifficulty]string{}
	for _, difficulty := range []SpeechDifficulty{DifficultySimple, DifficultyComplex} {
		difficulty := difficulty
		client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var payload struct {
				Messages []struct {
					Role    string `json:"role"`
					Content string `json:"content"`
				} `json:"messages"`
			}
			if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
				t.Fatal(err)
			}
			if len(payload.Messages) == 0 || payload.Messages[0].Role != "system" {
				t.Fatalf("payload = %+v", payload)
			}
			prompts[difficulty] = payload.Messages[0].Content
			w.Header().Set("Content-Type", "application/json")
			io.WriteString(w, `{"choices":[{"message":{"content":"ok"}}]}`)
		}))
		if _, err := client.Reply(context.Background(), nil, "Hello", difficulty, PartnerBuddy); err != nil {
			t.Fatalf("Reply(%s): %v", difficulty, err)
		}
	}

	simple := prompts[DifficultySimple]
	complex := prompts[DifficultyComplex]
	if simple == "" || complex == "" {
		t.Fatalf("prompts=%v", prompts)
	}
	if simple == complex {
		t.Fatalf("prompts must differ: %q", simple)
	}
	for _, needle := range []string{"short phrases", "everyday vocabulary", "in English", "Do not correct or explain the user's English"} {
		if !strings.Contains(simple, needle) {
			t.Errorf("simple prompt missing %q: %q", needle, simple)
		}
	}
	for _, needle := range []string{"more varied vocabulary", "more developed formulations", "in English", "Do not correct or explain the user's English"} {
		if !strings.Contains(complex, needle) {
			t.Errorf("complex prompt missing %q: %q", needle, complex)
		}
	}
}

func TestGroqErrorsAndNoRetry(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		body   string
		want   error
	}{
		{"upstream", 500, "secret body", ErrGroqUpstream}, {"rate limit", 429, "secret body", ErrGroqRateLimit}, {"malformed", 200, "{}", ErrGroqResponse},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				w.WriteHeader(tc.status)
				io.WriteString(w, tc.body)
			}))
			_, err := client.Transcribe(context.Background(), audioFixture(t, "electron-synthetic.webm"))
			if !errors.Is(err, tc.want) || calls != 1 {
				t.Fatalf("error=%v calls=%d", err, calls)
			}
			if strings.Contains(err.Error(), "secret") {
				t.Fatal("error leaked response")
			}
		})
	}
}

func TestGroqDeadline(t *testing.T) {
	released := make(chan struct{})
	client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-released:
		}
	}))
	defer close(released)
	client.deadline = 10 * time.Millisecond
	_, err := client.Transcribe(context.Background(), audioFixture(t, "electron-synthetic.webm"))
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("error = %v, want deadline", err)
	}
}

func TestGroqRolesAndDifficulty(t *testing.T) {
	for _, tc := range []struct {
		partner                Partner
		instruction, forbidden string
	}{
		{PartnerBuddy, "suggest a useful phrase", "take the order"},
		{PartnerMia, "take the order", "suggest a useful phrase"},
	} {
		for _, level := range []SpeechDifficulty{DifficultySimple, DifficultyComplex} {
			const question = "Let's practise ordering coffee"
			client := testGroq(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var payload struct {
					Messages []struct{ Role, Content string }
				}
				if err := json.NewDecoder(r.Body).Decode(&payload); err != nil || len(payload.Messages) != 2 {
					t.Errorf("bad chat request: %v", err)
					return
				}
				system := payload.Messages[0]
				style := simpleReplyPrompt
				if level == DifficultyComplex {
					style = complexReplyPrompt
				}
				if system.Role != "system" || !strings.Contains(system.Content, tc.instruction) || strings.Contains(system.Content, tc.forbidden) || !strings.Contains(system.Content, style) || payload.Messages[1].Content != question {
					t.Errorf("unexpected messages for %s/%s: %+v", tc.partner, level, payload.Messages)
				}
				io.WriteString(w, `{"choices":[{"message":{"content":"OK"}}]}`)
			}))
			if _, err := client.Reply(context.Background(), nil, question, level, tc.partner); err != nil {
				t.Fatal(err)
			}
		}
	}
}
