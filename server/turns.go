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
	"strings"
)

const (
	maxTurnBody    = 8 << 20
	maxTurnAudio   = 5 << 20
	maxTurnHistory = 256 << 10
	maxHistoryText = 16 << 10
	maxHistoryMsgs = 100
	maxTranscript  = 16 << 10
)

type Partner string

const (
	PartnerBuddy Partner = "buddy"
	PartnerMia   Partner = "mia"
)

type SpeechDifficulty string

const (
	DifficultySimple  SpeechDifficulty = "simple"
	DifficultyComplex SpeechDifficulty = "complex"
)

func normalizeDifficulty(value string) (SpeechDifficulty, bool) {
	switch SpeechDifficulty(value) {
	case "":
		return DifficultySimple, true
	case DifficultySimple, DifficultyComplex:
		return SpeechDifficulty(value), true
	default:
		return "", false
	}
}

type TurnAI interface {
	Transcribe(context.Context, []byte) (string, error)
	Reply(context.Context, []DialogueMessage, string, SpeechDifficulty, Partner) (string, error)
}

type turnHistoryObserver interface {
	turnHistory() string
}

type turnError struct {
	code   string
	status int
}

func (e turnError) Error() string { return e.code }

type transcribeModeKey struct{}

func withTranscribeMode(ctx context.Context, mode string) context.Context {
	return context.WithValue(ctx, transcribeModeKey{}, mode)
}

func transcribeMode(ctx context.Context) string {
	if mode, ok := ctx.Value(transcribeModeKey{}).(string); ok && mode != "" {
		return mode
	}
	return "final"
}

func newTranscribeHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		audio, err := parseAudio(r)
		if err != nil {
			writeTurnError(w, err)
			return
		}
		if ai == nil {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		mode := r.URL.Query().Get("mode")
		if mode != "draft" {
			mode = "final"
		}
		ctx := withTranscribeMode(r.Context(), mode)
		normalized, err := normalizeAudio(ctx, audio)
		if err != nil {
			writeTurnError(w, mapNormalizeError(err))
			return
		}
		transcript, err := ai.Transcribe(ctx, normalized)
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		transcript = strings.TrimSpace(transcript)
		if len(transcript) > maxTranscript {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		writeJSON(w, http.StatusOK, struct {
			Transcript string `json:"transcript"`
		}{transcript})
	})
}

func newReplyHandler(ai TurnAI) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || mediaType != "application/json" {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		body, err := io.ReadAll(io.LimitReader(r.Body, maxTurnBody+1))
		if err != nil {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		if len(body) > maxTurnBody {
			writeTurnError(w, turnError{"request_too_large", http.StatusRequestEntityTooLarge})
			return
		}
		var request struct {
			Transcript string            `json:"transcript"`
			History    []DialogueMessage `json:"history"`
			Difficulty *string           `json:"difficulty"`
			Partner    *Partner          `json:"partner"`
		}
		// Missing fields use the original defaults. Explicit null is invalid.
		defaultPartner := PartnerBuddy
		request.Partner = &defaultPartner
		request.Difficulty = new(string)
		if err := json.Unmarshal(body, &request); err != nil || request.Partner == nil || request.Difficulty == nil {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		transcript := strings.TrimSpace(request.Transcript)
		difficulty, ok := normalizeDifficulty(strings.TrimSpace(*request.Difficulty))
		partner := *request.Partner
		if (partner != PartnerBuddy && partner != PartnerMia) || transcript == "" || len(transcript) > maxTranscript || !validHistory(request.History) || !ok {
			writeTurnError(w, turnError{"invalid_request", http.StatusBadRequest})
			return
		}
		if ai == nil {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		reply, err := ai.Reply(r.Context(), request.History, transcript, difficulty, partner)
		if err != nil {
			writeTurnError(w, mapAIError(err))
			return
		}
		reply = strings.TrimSpace(reply)
		if reply == "" {
			writeTurnError(w, turnError{"upstream_error", http.StatusBadGateway})
			return
		}
		if observer, ok := ai.(turnHistoryObserver); ok {
			w.Header().Set("X-E2E-History", observer.turnHistory())
		}
		writeJSON(w, http.StatusOK, struct {
			Reply string `json:"reply"`
		}{reply})
	})
}

func parseAudio(r *http.Request) ([]byte, error) {
	mediaType, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "multipart/form-data" || params["boundary"] == "" {
		return nil, turnError{"invalid_request", http.StatusBadRequest}
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxTurnBody+1))
	if err != nil {
		return nil, turnError{"invalid_request", http.StatusBadRequest}
	}
	if len(body) > maxTurnBody {
		return nil, turnError{"request_too_large", http.StatusRequestEntityTooLarge}
	}
	reader := multipart.NewReader(bytes.NewReader(body), params["boundary"])
	var audio []byte
	seenAudio := false
	for {
		part, err := reader.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, turnError{"invalid_request", http.StatusBadRequest}
		}
		if part.FormName() != "audio" {
			continue
		}
		if seenAudio {
			return nil, turnError{"invalid_request", http.StatusBadRequest}
		}
		seenAudio = true
		if !supportedAudio(part) {
			return nil, turnError{"unsupported_audio", http.StatusUnsupportedMediaType}
		}
		audio, err = io.ReadAll(io.LimitReader(part, maxTurnAudio+1))
		if err != nil {
			return nil, turnError{"invalid_request", http.StatusBadRequest}
		}
		if len(audio) > maxTurnAudio {
			return nil, turnError{"audio_too_large", http.StatusRequestEntityTooLarge}
		}
	}
	if !seenAudio || len(audio) == 0 {
		return nil, turnError{"invalid_request", http.StatusBadRequest}
	}
	return audio, nil
}

func supportedAudio(part *multipart.Part) bool {
	mediaType, _, err := mime.ParseMediaType(part.Header.Get("Content-Type"))
	filename := strings.ToLower(part.FileName())
	return err == nil && mediaType == "audio/webm" && strings.HasSuffix(filename, ".webm")
}

func validHistory(history []DialogueMessage) bool {
	if len(history) > maxHistoryMsgs {
		return false
	}
	for i, message := range history {
		if message.Role != "user" && message.Role != "buddy" || strings.TrimSpace(message.Text) == "" || len(message.Text) > maxHistoryText {
			return false
		}
		if message.Role != []string{"user", "buddy"}[i%2] {
			return false
		}
	}
	return true
}

func mapAIError(err error) turnError {
	switch {
	case errors.Is(err, errInvalidAudio):
		return turnError{"unsupported_audio", http.StatusUnsupportedMediaType}
	case errors.Is(err, ErrGroqRateLimit):
		return turnError{"rate_limited", http.StatusTooManyRequests}
	case errors.Is(err, context.DeadlineExceeded):
		return turnError{"timeout", http.StatusGatewayTimeout}
	default:
		return turnError{"upstream_error", http.StatusBadGateway}
	}
}

func mapNormalizeError(err error) turnError {
	if errors.Is(err, errInvalidAudio) {
		return turnError{"unsupported_audio", http.StatusUnsupportedMediaType}
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return turnError{"timeout", http.StatusGatewayTimeout}
	}
	return turnError{"upstream_error", http.StatusBadGateway}
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(payload)
}

func writeTurnError(w http.ResponseWriter, cause error) {
	err, ok := cause.(turnError)
	if !ok {
		err = turnError{"invalid_request", http.StatusBadRequest}
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(err.status)
	json.NewEncoder(w).Encode(struct {
		Code string `json:"code"`
	}{err.code})
}
