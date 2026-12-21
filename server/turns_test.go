package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/textproto"
	"strings"
	"testing"
)

type fakeAI struct {
	audio             []byte
	history           []DialogueMessage
	transcript, reply string
	calls             []string
	mode              string
	difficulty        SpeechDifficulty
	partner           Partner
	err               error
	replyErr          error
}

func (f *fakeAI) Transcribe(ctx context.Context, audio []byte) (string, error) {
	f.calls = append(f.calls, "transcribe")
	f.mode = transcribeMode(ctx)
	f.audio = append([]byte(nil), audio...)
	return f.transcript, f.err
}
func (f *fakeAI) Reply(_ context.Context, history []DialogueMessage, transcript string, difficulty SpeechDifficulty, partner Partner) (string, error) {
	f.calls = append(f.calls, "reply")
	f.history = append([]DialogueMessage(nil), history...)
	f.difficulty = difficulty
	f.partner = partner
	if f.replyErr != nil {
		return "", f.replyErr
	}
	if f.err != nil {
		return "", f.err
	}
	if transcript != strings.TrimSpace(f.transcript) {
		return "", errors.New("wrong transcript")
	}
	return f.reply, nil
}

type historyFake struct {
	fakeAI
	header string
}

func (f *historyFake) turnHistory() string { return f.header }

func audioRequest(t *testing.T, path string, audio []byte, contentType string) *http.Request {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	part, err := mw.CreatePart(textHeader("audio", "turn.webm", "audio/webm"))
	if err != nil {
		t.Fatal(err)
	}
	part.Write(audio)
	mw.Close()
	req := httptest.NewRequest(http.MethodPost, path, &body)
	req.Header.Set("Content-Type", contentType+"; boundary="+mw.Boundary())
	return req
}

func transcribeRequest(t *testing.T, audio []byte) *http.Request {
	return audioRequest(t, "/v1/transcribe", audio, "multipart/form-data")
}

func replyRequest(t *testing.T, body string, contentType string) *http.Request {
	req := httptest.NewRequest(http.MethodPost, "/v1/replies", strings.NewReader(body))
	req.Header.Set("Content-Type", contentType)
	return req
}

func decodeBody(t *testing.T, rr *httptest.ResponseRecorder) map[string]string {
	t.Helper()
	var got map[string]string
	if err := json.Unmarshal(rr.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode body %q: %v", rr.Body.String(), err)
	}
	return got
}

func TestTranscribeSuccessNormalizesAudio(t *testing.T) {
	fake := &fakeAI{transcript: " hello "}
	req := transcribeRequest(t, audioFixture(t, "electron-synthetic.webm"))
	rr := httptest.NewRecorder()
	newTranscribeHandler(fake).ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	got := decodeBody(t, rr)
	if got["transcript"] != "hello" {
		t.Fatalf("response=%v", got)
	}
	if len(fake.calls) != 1 || fake.calls[0] != "transcribe" {
		t.Fatalf("calls=%v", fake.calls)
	}
	if len(fake.audio) < 4 || string(fake.audio[:4]) != "\x1a\x45\xdf\xa3" {
		t.Fatalf("normalized audio is not WebM: %q", fake.audio[:min(4, len(fake.audio))])
	}
}

func TestTranscribeNormalizesTruncatedWebM(t *testing.T) {
	full := audioFixture(t, "electron-synthetic.webm")
	for _, cut := range []int{len(full) / 2, len(full) * 3 / 4, len(full) - 64} {
		fake := &fakeAI{transcript: "partial"}
		req := transcribeRequest(t, full[:cut])
		rr := httptest.NewRecorder()
		newTranscribeHandler(fake).ServeHTTP(rr, req)
		if rr.Code != http.StatusOK || decodeBody(t, rr)["transcript"] != "partial" {
			t.Fatalf("cut=%d status=%d body=%s", cut, rr.Code, rr.Body.String())
		}
		if len(fake.audio) < 4 || string(fake.audio[:4]) != "\x1a\x45\xdf\xa3" {
			t.Fatalf("cut=%d normalized audio is not WebM", cut)
		}
	}
}

func TestTranscribeEmptyTranscriptIsOK(t *testing.T) {
	fake := &fakeAI{transcript: "   "}
	req := transcribeRequest(t, audioFixture(t, "digital-silence.webm"))
	rr := httptest.NewRecorder()
	newTranscribeHandler(fake).ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	if got := decodeBody(t, rr); got["transcript"] != "" {
		t.Fatalf("response=%v", got)
	}
}

func TestTranscribeRejectsBeforeAI(t *testing.T) {
	valid := audioFixture(t, "electron-synthetic.webm")
	for _, tc := range []struct {
		name, code string
		status     int
		build      func(*testing.T) *http.Request
	}{
		{"missing audio", "invalid_request", 400, func(t *testing.T) *http.Request {
			var body bytes.Buffer
			mw := multipart.NewWriter(&body)
			mw.WriteField("history", "[]")
			mw.Close()
			req := httptest.NewRequest(http.MethodPost, "/v1/transcribe", &body)
			req.Header.Set("Content-Type", "multipart/form-data; boundary="+mw.Boundary())
			return req
		}},
		{"malformed multipart", "invalid_request", 400, func(t *testing.T) *http.Request {
			req := httptest.NewRequest(http.MethodPost, "/v1/transcribe", strings.NewReader("not multipart"))
			req.Header.Set("Content-Type", "multipart/form-data; boundary=abc")
			return req
		}},
		{"wrong content type", "invalid_request", 400, func(t *testing.T) *http.Request {
			return audioRequest(t, "/v1/transcribe", valid, "application/json")
		}},
		{"unsupported audio part", "unsupported_audio", 415, func(t *testing.T) *http.Request {
			var body bytes.Buffer
			mw := multipart.NewWriter(&body)
			p, _ := mw.CreatePart(textHeader("audio", "turn.wav", "audio/wav"))
			p.Write(valid)
			mw.Close()
			req := httptest.NewRequest(http.MethodPost, "/v1/transcribe", &body)
			req.Header.Set("Content-Type", "multipart/form-data; boundary="+mw.Boundary())
			return req
		}},
		{"audio limit", "audio_too_large", 413, func(t *testing.T) *http.Request {
			return transcribeRequest(t, bytes.Repeat([]byte("x"), maxTurnAudio+1))
		}},
		{"undecodable audio", "unsupported_audio", 415, func(t *testing.T) *http.Request {
			return transcribeRequest(t, []byte("x"))
		}},
		{"header-only webm", "unsupported_audio", 415, func(t *testing.T) *http.Request {
			return transcribeRequest(t, valid[:4])
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeAI{transcript: "x"}
			rr := httptest.NewRecorder()
			newTranscribeHandler(fake).ServeHTTP(rr, tc.build(t))
			if rr.Code != tc.status {
				t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
			}
			if got := decodeBody(t, rr); got["code"] != tc.code || len(fake.calls) != 0 {
				t.Fatalf("code=%v calls=%v", got, fake.calls)
			}
		})
	}
}

func TestTranscribePassesDraftMode(t *testing.T) {
	for _, tc := range []struct {
		name, path, wantMode string
	}{
		{"draft mode", "/v1/transcribe?mode=draft", "draft"},
		{"final default", "/v1/transcribe", "final"},
		{"unknown mode is final", "/v1/transcribe?mode=other", "final"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeAI{transcript: "draft"}
			req := audioRequest(t, tc.path, audioFixture(t, "electron-synthetic.webm"), "multipart/form-data")
			rr := httptest.NewRecorder()
			newTranscribeHandler(fake).ServeHTTP(rr, req)
			if rr.Code != http.StatusOK || len(fake.calls) != 1 || fake.mode != tc.wantMode {
				t.Fatalf("status=%d mode=%q body=%s", rr.Code, fake.mode, rr.Body.String())
			}
		})
	}
}

func TestTranscribeErrors(t *testing.T) {
	for _, tc := range []struct {
		name   string
		aiErr  error
		code   string
		status int
	}{
		{"rate limit", ErrGroqRateLimit, "rate_limited", 429},
		{"timeout", context.DeadlineExceeded, "timeout", 504},
		{"upstream", ErrGroqUpstream, "upstream_error", 502},
		{"invalid audio", errInvalidAudio, "unsupported_audio", 415},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeAI{err: tc.aiErr}
			rr := httptest.NewRecorder()
			newTranscribeHandler(fake).ServeHTTP(rr, transcribeRequest(t, audioFixture(t, "electron-synthetic.webm")))
			if rr.Code != tc.status {
				t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
			}
			if got := decodeBody(t, rr); got["code"] != tc.code {
				t.Fatalf("code=%v", got)
			}
		})
	}
}

func TestReplySuccess(t *testing.T) {
	fake := &historyFake{fakeAI: fakeAI{transcript: " hello ", reply: " Hi there"}, header: `[{"role":"user","text":"Earlier"}]`}
	req := replyRequest(t, `{"transcript":" hello ","history":[{"role":"user","text":"Earlier"},{"role":"buddy","text":"Tell me more"}]}`, "application/json")
	rr := httptest.NewRecorder()
	newReplyHandler(fake).ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
	}
	if got := decodeBody(t, rr); got["reply"] != "Hi there" {
		t.Fatalf("response=%v", got)
	}
	if len(fake.history) != 2 || fake.history[0].Text != "Earlier" || len(fake.calls) != 1 || fake.calls[0] != "reply" {
		t.Fatalf("fake=%+v", fake)
	}
	if fake.difficulty != DifficultySimple {
		t.Fatalf("difficulty=%q", fake.difficulty)
	}
	if got := rr.Header().Get("X-E2E-History"); got != fake.header {
		t.Fatalf("X-E2E-History=%q want %q", got, fake.header)
	}
}

func TestReplyRejectsBeforeAI(t *testing.T) {
	valid := `{"transcript":"hi","history":[]}`
	for _, tc := range []struct {
		name, body, contentType, code string
		status                        int
	}{
		{"malformed json", `{"transcript":`, "application/json", "invalid_request", 400},
		{"wrong content type", valid, "text/plain", "invalid_request", 400},
		{"empty transcript", `{"transcript":"   ","history":[]}`, "application/json", "invalid_request", 400},
		{"transcript limit", `{"transcript":"` + strings.Repeat("x", maxTranscript+1) + `","history":[]}`, "application/json", "invalid_request", 400},
		{"bad history order", `{"transcript":"hi","history":[{"role":"buddy","text":"out of order"}]}`, "application/json", "invalid_request", 400},
		{"empty history text", `{"transcript":"hi","history":[{"role":"user","text":"  "}]}`, "application/json", "invalid_request", 400},
		{"history text limit", `{"transcript":"hi","history":[{"role":"user","text":"` + strings.Repeat("x", maxHistoryText+1) + `"}]}`, "application/json", "invalid_request", 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeAI{transcript: "x", reply: "y"}
			rr := httptest.NewRecorder()
			newReplyHandler(fake).ServeHTTP(rr, replyRequest(t, tc.body, tc.contentType))
			if rr.Code != tc.status {
				t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
			}
			if got := decodeBody(t, rr); got["code"] != tc.code || len(fake.calls) != 0 {
				t.Fatalf("code=%v calls=%v", got, fake.calls)
			}
		})
	}
}

func TestReplyDifficulty(t *testing.T) {
	for _, tc := range []struct {
		name string
		body string
		want SpeechDifficulty
	}{
		{"explicit simple", `{"transcript":"hi","history":[],"difficulty":"simple"}`, DifficultySimple},
		{"explicit complex", `{"transcript":"hi","history":[],"difficulty":"complex"}`, DifficultyComplex},
		{"missing defaults to simple", `{"transcript":"hi","history":[]}`, DifficultySimple},
		{"empty defaults to simple", `{"transcript":"hi","history":[],"difficulty":""}`, DifficultySimple},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeAI{transcript: "hi", reply: "ok"}
			rr := httptest.NewRecorder()
			newReplyHandler(fake).ServeHTTP(rr, replyRequest(t, tc.body, "application/json"))
			if rr.Code != http.StatusOK {
				t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
			}
			if len(fake.calls) != 1 || fake.difficulty != tc.want {
				t.Fatalf("calls=%v difficulty=%q want %q", fake.calls, fake.difficulty, tc.want)
			}
		})
	}
}

func TestReplyRejectsUnknownDifficultyBeforeAI(t *testing.T) {
	for _, tc := range []struct {
		name string
		body string
	}{
		{"unknown value", `{"transcript":"hi","history":[],"difficulty":"hard"}`},
		{"wrong type", `{"transcript":"hi","history":[],"difficulty":2}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeAI{transcript: "hi", reply: "ok"}
			rr := httptest.NewRecorder()
			newReplyHandler(fake).ServeHTTP(rr, replyRequest(t, tc.body, "application/json"))
			if rr.Code != http.StatusBadRequest {
				t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
			}
			if got := decodeBody(t, rr); got["code"] != "invalid_request" || len(fake.calls) != 0 {
				t.Fatalf("code=%v calls=%v", got, fake.calls)
			}
		})
	}
}

func TestReplyRejectsOversizedRequestAndTooManyMessages(t *testing.T) {
	fake := &fakeAI{transcript: "x", reply: "y"}
	rr := httptest.NewRecorder()
	newReplyHandler(fake).ServeHTTP(rr, replyRequest(t, strings.Repeat("x", maxTurnBody+1), "application/json"))
	if rr.Code != http.StatusRequestEntityTooLarge || decodeBody(t, rr)["code"] != "request_too_large" || len(fake.calls) != 0 {
		t.Fatalf("oversized status=%d body=%s", rr.Code, rr.Body.String())
	}

	history := make([]DialogueMessage, maxHistoryMsgs+1)
	for i := range history {
		if i%2 == 0 {
			history[i] = DialogueMessage{Role: "user", Text: "hi"}
		} else {
			history[i] = DialogueMessage{Role: "buddy", Text: "hello"}
		}
	}
	body, err := json.Marshal(struct {
		Transcript string            `json:"transcript"`
		History    []DialogueMessage `json:"history"`
	}{"hi", history})
	if err != nil {
		t.Fatal(err)
	}
	rr = httptest.NewRecorder()
	newReplyHandler(fake).ServeHTTP(rr, replyRequest(t, string(body), "application/json"))
	if rr.Code != http.StatusBadRequest || decodeBody(t, rr)["code"] != "invalid_request" || len(fake.calls) != 0 {
		t.Fatalf("history limit status=%d body=%s", rr.Code, rr.Body.String())
	}
}

func TestReplyErrors(t *testing.T) {
	for _, tc := range []struct {
		name   string
		aiErr  error
		reply  string
		code   string
		status int
	}{
		{"rate limit", ErrGroqRateLimit, "", "rate_limited", 429},
		{"timeout", context.DeadlineExceeded, "", "timeout", 504},
		{"upstream", ErrGroqUpstream, "", "upstream_error", 502},
		{"empty reply", nil, "  ", "upstream_error", 502},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeAI{reply: tc.reply, replyErr: tc.aiErr}
			rr := httptest.NewRecorder()
			newReplyHandler(fake).ServeHTTP(rr, replyRequest(t, `{"transcript":"hi","history":[]}`, "application/json"))
			if rr.Code != tc.status {
				t.Fatalf("status=%d body=%s", rr.Code, rr.Body.String())
			}
			if got := decodeBody(t, rr); got["code"] != tc.code {
				t.Fatalf("code=%v", got)
			}
		})
	}
}

func textHeader(name, filename, contentType string) textproto.MIMEHeader {
	h := make(textproto.MIMEHeader)
	h.Set("Content-Disposition", "form-data; name=\""+name+"\"; filename=\""+filename+"\"")
	h.Set("Content-Type", contentType)
	return h
}

func TestPartnerSelection(t *testing.T) {
	for _, tc := range []struct {
		field string
		want  Partner
	}{
		{"", PartnerBuddy}, {`,"partner":"buddy"`, PartnerBuddy}, {`,"partner":"mia"`, PartnerMia},
		{`,"partner":"other"`, ""}, {`,"partner":true`, ""}, {`,"partner":null`, ""}, {`,"difficulty":null`, ""},
	} {
		fake := &fakeAI{transcript: "hi", reply: "ok"}
		rr := httptest.NewRecorder()
		newReplyHandler(fake).ServeHTTP(rr, replyRequest(t, `{"transcript":"hi"`+tc.field+"}", "application/json"))
		if tc.want == "" {
			if rr.Code != 400 || len(fake.calls) != 0 || decodeBody(t, rr)["code"] != "invalid_request" {
				t.Errorf("%s: expected rejection before AI, got %d %v", tc.field, rr.Code, fake.calls)
			}
		} else if rr.Code != 200 || fake.partner != tc.want {
			t.Errorf("%s: status=%d partner=%s", tc.field, rr.Code, fake.partner)
		}
	}
}
