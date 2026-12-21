'use client';

import { useEffect, useRef, useState } from 'react';
import { downloadConversation } from './export';
import { pickStarterTopic } from './starter-topics';

import { author, partners, type Partner, type Message } from './partners';
type Status = 'ready' | 'recording' | 'transcribing' | 'generatingReply';
type SpeechDifficulty = 'simple' | 'complex';
type FailedTranscription = { audio: Blob; history: Message[]; retryable: boolean };
type FailedReply = { transcript: string; history: Message[] };

const maxHistoryMessages = 100;
const growthNotice = 'Во время записи аудио и текст диалога передаются в Groq для распознавания и подготовки ответа.';
const speechThreshold = 0.02;
const speechHoldMs = 600;
const detectorIntervalMs = 100;
const draftTickMs = 200;
const draftIntervalSteps: Array<{ untilMs: number; intervalMs: number }> = [
  { untilMs: 10_000, intervalMs: 1500 },
  { untilMs: 30_000, intervalMs: 2500 },
  { untilMs: 60_000, intervalMs: 4000 },
];
const maxDraftIntervalMs = 6000;

type VoiceDetector = {
  context: AudioContext;
  source: MediaStreamAudioSourceNode;
  analyser: AnalyserNode;
  floatData: Float32Array;
  byteData: Uint8Array;
  timer: number;
  lastVoice: number;
  speechActive: boolean;
};

class TurnFailure extends Error {
  retryable: boolean;
  constructor(retryable: boolean) {
    super('turn failure');
    this.retryable = retryable;
  }
}

function draftInterval(elapsedMs: number): number {
  for (const step of draftIntervalSteps) {
    if (elapsedMs < step.untilMs) return step.intervalMs;
  }
  return maxDraftIntervalMs;
}

function retryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [status, setStatus] = useState<Status>('ready');
  const [opening, setOpening] = useState(false);
  const [partner, setPartner] = useState<Partner>('buddy');
  const [difficulty, setDifficulty] = useState<SpeechDifficulty>('simple');
  const [draft, setDraft] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [failedTranscription, setFailedTranscription] = useState<FailedTranscription | null>(null);
  const [failedReply, setFailedReply] = useState<FailedReply | null>(null);
  const [starterTopic, setStarterTopic] = useState<string | null>(null);
  const [copiedMessage, setCopiedMessage] = useState<number | null>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const recorderMime = useRef('audio/webm');
  const chunks = useRef<Blob[]>([]);
  const spaceHeld = useRef(false);
  const pendingStart = useRef<{ token: number; fromSpace: boolean } | null>(null);
  const sessionToken = useRef(0);
  const cancelledToken = useRef<number | null>(null);
  const recorderToken = useRef<number | null>(null);
  const statusRef = useRef<Status>('ready');
  const messagesRef = useRef<Message[]>([]);
  const draftSeq = useRef(0);
  const lastAppliedDraftSeq = useRef(0);
  const draftAbort = useRef<AbortController | null>(null);
  const draftInFlight = useRef(false);
  const hasNewAudio = useRef(false);
  const acceptingDrafts = useRef(false);
  const recordingStartedAt = useRef(0);
  const lastDraftAt = useRef(0);
  const draftTimer = useRef<number | null>(null);
  const stopTimer = useRef<number | null>(null);
  const meter = useRef<HTMLMeterElement>(null);
  const detector = useRef<VoiceDetector | null>(null);

  statusRef.current = status;
  messagesRef.current = messages;

  const stopDetector = () => {
    if (meter.current) meter.current.value = 0;
    const active = detector.current;
    if (!active) return;
    window.clearInterval(active.timer);
    try {
      active.source.disconnect();
    } catch {
      /* The graph is already torn down. */
    }
    try {
      if (typeof active.context.close === 'function') void active.context.close().catch(() => undefined);
    } catch {
      /* Closing an already closed context is harmless. */
    }
    detector.current = null;
  };

  const stopDraftRuntime = () => {
    acceptingDrafts.current = false;
    if (draftTimer.current !== null) {
      window.clearInterval(draftTimer.current);
      draftTimer.current = null;
    }
    stopDetector();
    const controller = draftAbort.current;
    draftAbort.current = null;
    if (controller) controller.abort();
    draftInFlight.current = false;
  };

  const sendDraft = async (token: number) => {
    const audio = new Blob(chunks.current, { type: recorderMime.current || 'audio/webm' });
    if (!audio.size) return;
    hasNewAudio.current = false;
    const seq = ++draftSeq.current;
    const controller = new AbortController();
    draftAbort.current = controller;
    draftInFlight.current = true;
    const form = new FormData();
    form.append('audio', audio, 'turn.webm');
    try {
      const response = await fetch('/v1/transcribe?mode=draft', { method: 'POST', body: form, signal: controller.signal });
      if (!response.ok) return;
      const result = await response.json() as { transcript?: string };
      const text = (result.transcript ?? '').trim();
      if (!text) return;
      if (token !== sessionToken.current || statusRef.current !== 'recording' || !acceptingDrafts.current || seq <= lastAppliedDraftSeq.current) return;
      lastAppliedDraftSeq.current = seq;
      setDraft(text);
    } catch {
      /* An intermediate failure keeps recording and the last available draft. */
    } finally {
      if (draftAbort.current === controller) {
        draftAbort.current = null;
        draftInFlight.current = false;
      }
    }
  };

  const startDetector = (stream: MediaStream) => {
    let context: AudioContext | null = null;
    try {
      const AudioCtor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtor) return;
      context = new AudioCtor();
      if (context.state === 'suspended' && typeof context.resume === 'function') void context.resume();
      const source = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);
      const floatData = new Float32Array(analyser.fftSize);
      const byteData = new Uint8Array(analyser.fftSize);
      const current: VoiceDetector = {
        context,
        source,
        analyser,
        floatData,
        byteData,
        timer: 0,
        lastVoice: 0,
        speechActive: false,
      };
      current.timer = window.setInterval(() => {
        try {
          let rms = 0;
          if (typeof analyser.getFloatTimeDomainData === 'function') {
            analyser.getFloatTimeDomainData(floatData);
            let sum = 0;
            for (let i = 0; i < floatData.length; i += 1) sum += floatData[i] * floatData[i];
            rms = Math.sqrt(sum / floatData.length);
          } else {
            analyser.getByteTimeDomainData(byteData);
            let sum = 0;
            for (let i = 0; i < byteData.length; i += 1) {
              const sample = (byteData[i] - 128) / 128;
              sum += sample * sample;
            }
            rms = Math.sqrt(sum / byteData.length);
          }
          const track = stream.getAudioTracks?.()[0];
          if (track && (!track.enabled || track.muted || track.readyState !== 'live')) rms = 0;
          if (meter.current) meter.current.value = Math.min(1, Math.sqrt(2 * rms));
          const now = Date.now();
          if (rms > speechThreshold) current.lastVoice = now;
          current.speechActive = now - current.lastVoice <= speechHoldMs;
        } catch {
          stopDetector();
        }
      }, detectorIntervalMs);
      detector.current = current;
    } catch {
      if (context && typeof context.close === 'function') void context.close().catch(() => undefined);
      detector.current = null;
    }
  };

  // Preview owns its stream. Only a recording can start the draft timer.
  const [inputs, setInputs] = useState<MediaDeviceInfo[]>([]);
  const [inputId, setInputId] = useState('');
  const [previewing, setPreviewing] = useState(false);
  const previewStream = useRef<MediaStream | null>(null);
  const previewVersion = useRef(0);
  const deviceVersion = useRef(0);
  const selectedInput = useRef('');

  const stopPreview = () => {
    previewVersion.current++;
    if (previewStream.current) {
      previewStream.current.getTracks().forEach(track => track.stop());
      previewStream.current = null;
      stopDetector();
    }
    setPreviewing(false);
  };

  const refreshInputs = async () => {
    const version = ++deviceVersion.current;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      if (version !== deviceVersion.current) return;
      const available = devices.filter(d => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default');
      setInputs(available);
      if (selectedInput.current && !available.some(d => d.deviceId === selectedInput.current)) {
        selectedInput.current = '';
        setInputId('');
        stopPreview();
        setNotice('Микрофон отключён. Выбран системный вход.');
      }
    } catch {
      // The default device can still be opened without device enumeration.
    }
  };

  const openInput = (id: string) => navigator.mediaDevices.getUserMedia({
    audio: {autoGainControl: false, ...(id ? {deviceId: {exact: id}} : {})},
    video: false,
  });

  const startPreview = async (id: string) => {
    stopPreview();
    const version = previewVersion.current;
    setPreviewing(true);
    setNotice('');
    try {
      const stream = await openInput(id);
      if (version !== previewVersion.current) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      previewStream.current = stream;
      startDetector(stream);
      void refreshInputs();
      if (!detector.current) {
        stopPreview();
        setNotice('Шкала недоступна на этом устройстве.');
      }
    } catch {
      if (version !== previewVersion.current) return;
      stopPreview();
      setNotice('Не удалось проверить микрофон. Проверьте подключение и разрешение на доступ.');
    }
  };

  useEffect(() => {
    const media = navigator.mediaDevices;
    void refreshInputs();
    media?.addEventListener?.('devicechange', refreshInputs);
    window.addEventListener('blur', stopPreview);
    return () => {
      deviceVersion.current++;
      media?.removeEventListener?.('devicechange', refreshInputs);
      window.removeEventListener('blur', stopPreview);
      stopPreview();
    };
  }, []);

  const startDraftRuntime = (stream: MediaStream, token: number) => {
    acceptingDrafts.current = true;
    hasNewAudio.current = false;
    recordingStartedAt.current = Date.now();
    lastDraftAt.current = Date.now();
    startDetector(stream);
    draftTimer.current = window.setInterval(() => {
      if (statusRef.current !== 'recording' || !acceptingDrafts.current || token !== sessionToken.current) return;
      if (draftInFlight.current || !hasNewAudio.current) return;
      const active = detector.current;
      if (active && !active.speechActive) return;
      const now = Date.now();
      if (now - lastDraftAt.current < draftInterval(now - recordingStartedAt.current)) return;
      lastDraftAt.current = now;
      void sendDraft(token);
    }, draftTickMs);
  };

  const requestReply = async (transcript: string, history: Message[], difficultyValue: SpeechDifficulty) => {
    setStatus('generatingReply');
    statusRef.current = 'generatingReply';
    setNotice('');
    try {
      const response = await fetch('/v1/replies', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          transcript, difficulty: difficultyValue, partner,
          history: history.map(({role, text}) => ({role, text})),
        }),
      });
      if (!response.ok) throw new TurnFailure(retryableStatus(response.status));
      const result = await response.json() as { reply?: string };
      const reply = (result.reply ?? '').trim();
      if (!reply) throw new TurnFailure(true);
      setMessages((current) => [...current, { role: 'buddy', text: reply, partner }]);
      setFailedReply(null);
      setStatus('ready');
      statusRef.current = 'ready';
      setNotice('Реплика обработана.');
    } catch (error) {
      const retryable = error instanceof TurnFailure ? error.retryable : true;
      setFailedReply(retryable ? { transcript, history: [...history] } : null);
      setStatus('ready');
      statusRef.current = 'ready';
      setNotice('Не удалось получить ответ ' + partners[partner].name + (retryable ? '. Попробуйте ещё раз.' : '. Начните новый разговор.'));
    }
  };

  const transcribeFinal = async (audio: Blob, history: Message[]) => {
    stopDraftRuntime();
    setFailedReply(null);
    if (!audio.size) {
      setDraft(null);
      setFailedTranscription(null);
      setStatus('ready');
      statusRef.current = 'ready';
      setNotice('Не удалось записать звук. Попробуйте ещё раз.');
      return;
    }
    setStatus('transcribing');
    statusRef.current = 'transcribing';
    setNotice('');
    const form = new FormData();
    form.append('audio', audio, 'turn.webm');
    try {
      const response = await fetch('/v1/transcribe', { method: 'POST', body: form });
      if (!response.ok) throw new TurnFailure(retryableStatus(response.status));
      const result = await response.json() as { transcript?: string };
      const transcript = (result.transcript ?? '').trim();
      if (!transcript) {
        setDraft(null);
        setFailedTranscription({ audio, history: [...history], retryable: false });
        setStatus('ready');
        statusRef.current = 'ready';
        setNotice('Не удалось разобрать запись. Запишите реплику заново.');
        return;
      }
      setDraft(null);
      setFailedTranscription(null);
      setMessages([...history, { role: 'user', text: transcript }]);
      void requestReply(transcript, history, difficulty);
    } catch (error) {
      const retryable = error instanceof TurnFailure ? error.retryable : true;
      setDraft(null);
      setFailedTranscription({ audio, history: [...history], retryable });
      setStatus('ready');
      statusRef.current = 'ready';
      setNotice(retryable ? 'Не удалось отправить запись. Повторите отправку или запишите новую реплику.' : 'Не удалось разобрать запись. Запишите реплику заново.');
    }
  };

  const finalizeRecording = (audio: Blob, history: Message[]) => {
    void transcribeFinal(audio, history);
  };

  const stopRecording = () => {
    const active = recorder.current;
    if (active?.state !== 'recording') return;
    const token = sessionToken.current;
    sessionToken.current += 1;
    stopDraftRuntime();
    if (stopTimer.current !== null) {
      window.clearTimeout(stopTimer.current);
      stopTimer.current = null;
    }
    if (chunks.current.length === 0) {
      // Stopping before the first capture frame yields an empty Blob.
      stopTimer.current = window.setTimeout(() => {
        stopTimer.current = null;
        if (cancelledToken.current !== token && active.state === 'recording') active.stop();
      }, 120);
      return;
    }
    active.stop();
  };

  const cancelRecording = (message: string) => {
    cancelledToken.current = recorderToken.current ?? sessionToken.current;
    recorderToken.current = null;
    sessionToken.current += 1;
    pendingStart.current = null; setOpening(false);
    if (stopTimer.current !== null) {
      window.clearTimeout(stopTimer.current);
      stopTimer.current = null;
    }
    stopDraftRuntime();
    setDraft(null);
    setFailedTranscription(null);
    setFailedReply(null);
    const activeRecorder = recorder.current;
    if (activeRecorder?.state === 'recording') activeRecorder.stop();
    activeRecorder?.stream.getTracks().forEach((track) => track.stop());
    recorder.current = null;
    setStatus('ready');
    statusRef.current = 'ready';
    setNotice(message);
  };

  const copyMessage = async (index: number, text: string) => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(text);
    } catch {
      setNotice('Не удалось скопировать реплику. Попробуйте ещё раз.');
      return;
    }
    setCopiedMessage(index);
    if (copyTimer.current) clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => setCopiedMessage(null), 2000);
  };

  const startNewConversation = () => {
    setCopiedMessage(null);
    setStarterTopic(pickStarterTopic());
    setMessages([]);
    setFailedTranscription(null);
    setFailedReply(null);
    setDraft(null);
    setNotice('Новый разговор начат.');
  };

  const startRecording = async (fromSpace = false) => {
    if (pendingStart.current || status !== 'ready' || messages.length >= maxHistoryMessages || messages.at(-1)?.role === 'user') {
      if (messages.length >= maxHistoryMessages) setNotice('История заполнена. Начните новый разговор.');
      return;
    }
    stopDraftRuntime();
    stopPreview();
    const token = ++sessionToken.current;
    pendingStart.current = { token, fromSpace };
    setOpening(true);
    let acquired: MediaStream | undefined;
    try {
      const stream = await openInput(inputId);
      acquired = stream;
      if (pendingStart.current?.token !== token || (fromSpace && !spaceHeld.current)) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      pendingStart.current = null; setOpening(false);
      void refreshInputs();
      const mediaRecorder = new MediaRecorder(stream);
      recorderMime.current = mediaRecorder.mimeType || 'audio/webm';
      chunks.current = [];
      draftSeq.current = 0;
      lastAppliedDraftSeq.current = 0;
      setDraft(null);
      setFailedTranscription(null);
      setFailedReply(null);
      mediaRecorder.ondataavailable = (event) => {
        if (recorderToken.current === token && event.data.size) {
          chunks.current.push(event.data);
          hasNewAudio.current = true;
        }
      };
      mediaRecorder.onerror = () => {
        if (recorderToken.current !== token) return;
        cancelledToken.current = token;
        sessionToken.current += 1;
        recorderToken.current = null;
        stopDraftRuntime();
        stream.getTracks().forEach((track) => track.stop());
        recorder.current = null;
        setDraft(null);
        setStatus('ready');
        statusRef.current = 'ready';
        setNotice('Запись прервалась. Попробуйте ещё раз.');
      };
      mediaRecorder.onstop = () => {
        if (recorderToken.current !== token) return;
        if (stopTimer.current !== null) {
          window.clearTimeout(stopTimer.current);
          stopTimer.current = null;
        }
        stream.getTracks().forEach((track) => track.stop());
        if (recorder.current === mediaRecorder) recorder.current = null;
        if (recorderToken.current === token) recorderToken.current = null;
        if (cancelledToken.current === token) return;
        const audio = new Blob(chunks.current, { type: recorderMime.current || 'audio/webm' });
        finalizeRecording(audio, [...messagesRef.current]);
      };
      recorder.current = mediaRecorder;
      recorderToken.current = token;
      mediaRecorder.start(500);
      statusRef.current = 'recording';
      setStatus('recording');
      setNotice('Идёт запись. Отпустите пробел или нажмите «Остановить и отправить».');
      startDraftRuntime(stream, token);
    } catch {
      acquired?.getTracks().forEach(track => track.stop());
      if (sessionToken.current !== token) return;
      pendingStart.current = null; setOpening(false);
      setStatus('ready');
      statusRef.current = 'ready';
      setNotice('Не удалось включить микрофон. Разрешите Buddy доступ к микрофону в настройках системы и проверьте выбранное устройство.');
    }
  };

  useEffect(() => {
    setStarterTopic(pickStarterTopic());
  }, []);

  useEffect(() => () => {
    if (copyTimer.current) clearTimeout(copyTimer.current);
    stopDraftRuntime();
  }, []);

  useEffect(() => {
    void fetch('/healthz').then((response) => {
      if (!response.ok) throw new Error('health check failed');
    }).catch(() => setNotice('Сервер Buddy недоступен. Запустите Go-сервис и откройте Buddy снова.'));
  }, []);

  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || event.repeat || spaceHeld.current || (event.target as HTMLElement)?.matches('button, input, textarea, select')) return;
      event.preventDefault(); spaceHeld.current = true; void startRecording(true);
    };
    const up = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || !spaceHeld.current) return;
      event.preventDefault();
      spaceHeld.current = false;
      if (pendingStart.current?.fromSpace) {
        pendingStart.current = null; setOpening(false);
        sessionToken.current += 1;
        return;
      }
      stopRecording();
    };
    const blur = () => {
      if (spaceHeld.current || pendingStart.current || recorder.current) {
        spaceHeld.current = false;
        cancelRecording('Запись отменена: окно Buddy больше не активно.');
      }
    };
    window.addEventListener('keydown', down); window.addEventListener('keyup', up); window.addEventListener('blur', blur);
    return () => { window.removeEventListener('keydown', down); window.removeEventListener('keyup', up); window.removeEventListener('blur', blur); };
  });

  const feed = useRef<HTMLElement>(null);
  useEffect(() => {
    if (feed.current) feed.current.scrollTop = feed.current.scrollHeight;
  }, [messages, draft, status]);

  const historyFull = messages.length >= maxHistoryMessages;
  const busy = opening || status === 'transcribing' || status === 'generatingReply';
  const statusText = status === 'recording'
    ? 'Говорите по-английски.'
    : status === 'transcribing'
      ? 'Распознаю речь…'
      : status === 'generatingReply'
        ? partners[partner].name + ' готовит ответ'
        : 'Зажмите пробел, чтобы говорить. Отпустите, чтобы остановить запись.';

  return <main className="shell">
    <header>
      <h1 className="brand" aria-label="buddy" lang="en">
        <img src="/brand/bear.webp" width="51" height="56" alt="" />
        <img src="/brand/buddy.svg" width="116" height="40" alt="" />
      </h1>
      <div className="difficulty" role="group" aria-label="Сложность речи Buddy">
        <button
          type="button"
          className={difficulty === 'simple' ? 'selected' : ''}
          aria-pressed={difficulty === 'simple'}
          disabled={opening || status !== 'ready'}
          onClick={(event) => { setDifficulty('simple'); event.currentTarget.blur(); }}
        >Простая речь</button>
        <button
          type="button"
          className={difficulty === 'complex' ? 'selected' : ''}
          aria-pressed={difficulty === 'complex'}
          disabled={opening || status !== 'ready'}
          onClick={(event) => { setDifficulty('complex'); event.currentTarget.blur(); }}
        >Сложная речь</button>
      </div>
      <button className="secondary" disabled={!messages.length} onClick={() => downloadConversation(messages.map(m => ({
        author: author(m), text: m.text,
      })))}>Скачать .md</button>
      {messages.length > 0 && <button className="secondary"  disabled={opening || status !== 'ready'} onClick={startNewConversation}>Новый разговор</button>}
    </header>
    <div className="partners" role="group" aria-label="Собеседник">
      {(Object.keys(partners) as Partner[]).map(id => (
        <button key={id} type="button" aria-pressed={partner === id}
          disabled={opening || status !== 'ready' || !!failedReply}
          onClick={event => { setPartner(id); event.currentTarget.blur(); }}>
          <img src={partners[id].avatar} alt="" width="38" height="38" />
          <span>{partners[id].name}<small>{partners[id].description}</small></span>
        </button>
      ))}
    </div>
    <section ref={feed} className="conversation" aria-live="polite">
      {messages.length === 0 ? <>
        <p className="empty">Чтобы начать, скажите что-нибудь по-английски.</p>
        {starterTopic !== null && <aside className="starter-topic">
          <p className="starter-topic-label">Можно начать с вопроса:</p>
          <p className="starter-topic-question" lang="en">{starterTopic}</p>
          <button onClick={() => setStarterTopic((current) => pickStarterTopic(current))}>Другая тема</button>
        </aside>}
      </> : messages.map((message, index) => <article className={`message ${message.role}`} key={`${message.role}-${index}`}><div className="message-header"><div className="label">{message.role === 'buddy' && <img src={partners[message.partner].avatar} width="26" height="26" alt="" />}{author(message)}</div><button type="button" className="copy" onClick={() => void copyMessage(index, message.text)}>{copiedMessage === index ? 'Скопировано' : 'Копировать'}</button></div><p lang="en">{message.text}</p></article>)}
      {draft !== null && <article className="draft"><div className="label">Черновик</div><p lang="en">{draft}</p></article>}
    </section>
    <div className="audio-panel">
      <select aria-label="Микрофон" value={inputId} disabled={opening || status !== 'ready'}
        onChange={event => {
          const id = event.currentTarget.value;
          selectedInput.current = id;
          setInputId(id);
          if (previewing) void startPreview(id);
          event.currentTarget.blur();
        }}>
        <option value="">Системный микрофон</option>
        {inputs.map((item, index) => <option key={item.deviceId} value={item.deviceId}>
          {item.label || 'Микрофон ' + (index + 1)}
        </option>)}
      </select>
      <button className="secondary" disabled={opening || status !== 'ready'} aria-pressed={previewing}
        onClick={event => {
          if (previewing) stopPreview();
          else void startPreview(inputId);
          event.currentTarget.blur();
        }}>{previewing ? 'Завершить проверку' : 'Проверить микрофон'}</button>
      <meter ref={meter} min={0} max={1} aria-label="Уровень микрофона" />
    </div>
    <footer>
      <button className={status === 'recording' ? 'recording' : ''} onClick={() => status === 'recording' ? stopRecording() : void startRecording()} disabled={busy || historyFull || messages.at(-1)?.role === 'user'}>{status === 'recording' ? 'Остановить и отправить' : 'Записать'}</button>
      {failedTranscription?.retryable && <button onClick={() => void transcribeFinal(failedTranscription.audio, failedTranscription.history)} disabled={busy || previewing}>Повторить</button>}
      {failedTranscription && !failedTranscription.retryable && <button onClick={() => setFailedTranscription(null)} disabled={busy}>Записать заново</button>}
      {failedReply && <button onClick={() => void requestReply(failedReply.transcript, failedReply.history, difficulty)} disabled={busy || previewing}>Повторить</button>}
      <span>{statusText}</span>
      <small className="groq-notice">{growthNotice}</small>
      {notice && <small>{notice}</small>}
    </footer>
  </main>;
}
