//go:build e2e

package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"os"
	"strconv"
	"sync"
	"time"
)

type e2eFakeAI struct {
	lastHistory   []DialogueMessage
	mu            sync.Mutex
	retryTest     bool
	attempt       int
	failedAudio   [sha256.Size]byte
	empty         bool
	draftCalls    int
	replyCalls    int
	draftFailOnce bool
	replyFailOnce bool
	draftStale    bool
	draftDelay    time.Duration
	finalDelay    time.Duration
	replyDelay    time.Duration
}

func envDuration(name string) time.Duration {
	ms, err := strconv.Atoi(os.Getenv(name))
	if err != nil || ms <= 0 {
		return 0
	}
	return time.Duration(ms) * time.Millisecond
}

func waitDelay(ctx context.Context, delay time.Duration) error {
	if delay <= 0 {
		return nil
	}
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func (ai *e2eFakeAI) Transcribe(ctx context.Context, audio []byte) (string, error) {
	if transcribeMode(ctx) == "draft" {
		ai.mu.Lock()
		ai.draftCalls++
		call := ai.draftCalls
		ai.mu.Unlock()
		if ai.draftFailOnce && call == 2 {
			return "", errors.New("draft transcription failure")
		}
		text := "I like to practice English"
		if call == 1 {
			if ai.draftStale {
				text = "stale draft"
			} else {
				text = "I like to"
			}
		}
		if call == 1 {
			if err := waitDelay(ctx, ai.draftDelay); err != nil {
				return "", err
			}
		}
		return text, nil
	}
	if err := waitDelay(ctx, ai.finalDelay); err != nil {
		return "", err
	}
	ai.mu.Lock()
	defer ai.mu.Unlock()
	if ai.retryTest {
		ai.attempt++
		if len(audio) == 0 {
			return "", errors.New("missing recording")
		}
		switch ai.attempt {
		case 2:
			ai.failedAudio = sha256.Sum256(audio)
			return "", context.DeadlineExceeded
		case 3:
			if sha256.Sum256(audio) != ai.failedAudio {
				return "", errors.New("recording changed on retry")
			}
		}
	}
	if ai.empty {
		return "", nil
	}
	return "I like to practice English", nil
}

func (ai *e2eFakeAI) Reply(ctx context.Context, history []DialogueMessage, transcript string, difficulty SpeechDifficulty, partner Partner) (string, error) {
	if err := waitDelay(ctx, ai.replyDelay); err != nil {
		return "", err
	}
	ai.mu.Lock()
	defer ai.mu.Unlock()
	ai.replyCalls++
	if ai.replyFailOnce && ai.replyCalls == 1 {
		return "", context.DeadlineExceeded
	}
	ai.lastHistory = append([]DialogueMessage(nil), history...)
	if partner == PartnerMia {
		if difficulty == DifficultyComplex {
			return "Welcome to our cafe! Would you prefer a velvety latte or a bold espresso today?", nil
		}
		return "Welcome! What size coffee would you like?", nil
	}
	if transcript == "Let's practise ordering coffee" {
		return "Try saying ‘Could I have a latte, please?’", nil
	}
	if difficulty == DifficultyComplex {
		return "That sounds wonderful, and I would love to hear what makes English practice enjoyable for you.", nil
	}
	if len(history) == 2 &&
		history[0].Role == "user" && history[0].Text == "I like to practice English" &&
		history[1].Role == "buddy" && history[1].Text == "That sounds great!" {
		return "I remember your English practice.", nil
	}
	return "That sounds great!", nil
}

func (ai *e2eFakeAI) turnHistory() string {
	ai.mu.Lock()
	defer ai.mu.Unlock()
	data, _ := json.Marshal(ai.lastHistory)
	return string(data)
}

func e2eAI() TurnAI {
	return &e2eFakeAI{
		retryTest:     os.Getenv("BUDDY_E2E_RETRY_SECOND") == "1",
		empty:         os.Getenv("BUDDY_E2E_EMPTY_TRANSCRIPT") == "1",
		draftFailOnce: os.Getenv("BUDDY_E2E_DRAFT_FAIL_ONCE") == "1",
		replyFailOnce: os.Getenv("BUDDY_E2E_REPLY_FAIL_ONCE") == "1",
		draftStale:    os.Getenv("BUDDY_E2E_DRAFT_STALE") == "1",
		draftDelay:    envDuration("BUDDY_E2E_DRAFT_DELAY_MS"),
		finalDelay:    envDuration("BUDDY_E2E_FINAL_TRANSCRIBE_DELAY_MS"),
		replyDelay:    envDuration("BUDDY_E2E_REPLY_DELAY_MS"),
	}
}
