import { config } from '../config.js';
import { copy, intentFromMockText, type VoiceEvent, type VoiceMetrics } from './voice.js';
import type { Language } from './languages.js';

export const localVoiceLanguages = ['en-IN', 'hi-IN', 'te-IN'] as const;
export type LocalVoiceLanguage = (typeof localVoiceLanguages)[number];

export interface LocalVoiceInput {
  name: string;
  preferredLanguage?: string | null;
  defaultLanguage: Language;
  userText?: string;
  conversationContext?: string;
  audio?: Uint8Array;
  turnId?: string;
  signal?: AbortSignal;
}

export interface VoiceTurnResult {
  provider: 'mock' | 'groq-cloud';
  language: Language;
  fallbackReason?: string;
  errorCode?: string;
  transcript?: string;
  responseText: string;
  events: VoiceEvent[];
  metrics: VoiceMetrics;
}

export class LocalVoiceError extends Error {
  constructor(
    message: string,
    public readonly code = 'LOCAL_VOICE_UNAVAILABLE',
  ) {
    super(message);
    this.name = 'LocalVoiceError';
  }
}

export interface ConversationProvider {
  streamResponse(input: {
    language: LocalVoiceLanguage;
    name: string;
    userText?: string;
    conversationContext?: string;
    signal?: AbortSignal;
  }): AsyncGenerator<string>;
}

export function languageSwitchFromText(text: string): LocalVoiceLanguage | undefined {
  const value = text.toLowerCase();
  if (
    /(respond|reply|speak|switch).*\b(english|en-in)\b/.test(value) ||
    value.includes('\u0905\u0902\u0917\u094d\u0930\u0947\u091c\u0940 \u092e\u0947\u0902')
  )
    return 'en-IN';
  if (
    /(respond|reply|speak|switch).*\b(hindi|hi-in)\b/.test(value) ||
    value.includes('\u0939\u093f\u0902\u0926\u0940 \u092e\u0947\u0902')
  )
    return 'hi-IN';
  if (
    /(respond|reply|speak|switch).*\b(telugu|te-in)\b/.test(value) ||
    value.includes('\u0c24\u0c46\u0932\u0941\u0917\u0941\u0932\u094b')
  )
    return 'te-IN';
  if (/(respond|reply|speak|switch).*\b(english|en-in)\b|अंग्रेज़ी में|अंग्रेजी में/i.test(value))
    return 'en-IN';
  if (/(respond|reply|speak|switch).*\b(hindi|hi-in)\b|हिंदी में|हिन्दी में/i.test(value)) return 'hi-IN';
  if (/(respond|reply|speak|switch).*\b(telugu|te-in)\b|తెలుగులో|తెలుగు లో/i.test(value))
    return 'te-IN';
  return undefined;
}

export function conversationLanguage(
  preferred: string | null | undefined,
  campaignDefault: Language,
  userText?: string,
): { language: LocalVoiceLanguage; fallbackReason?: string } {
  const selected = localLanguageOrFallback(preferred, campaignDefault);
  const switched = languageSwitchFromText(userText ?? '');
  if (switched && switched !== selected.language)
    return { language: switched, fallbackReason: 'language_switched_by_user' };
  return selected;
}

export interface SpeechBridge {
  transcribe(
    audio: Uint8Array,
    language: LocalVoiceLanguage,
    signal?: AbortSignal,
  ): Promise<{ text: string; latencyMs?: number }>;
  synthesize(
    text: string,
    language: LocalVoiceLanguage,
    signal?: AbortSignal,
  ): Promise<{ audio: Buffer; contentType: string; latencyMs?: number }>;
}

export function normalizeWavHeader(audio: Buffer): Buffer {
  if (
    audio.length < 12 ||
    audio.toString('ascii', 0, 4) !== 'RIFF' ||
    audio.toString('ascii', 8, 12) !== 'WAVE'
  )
    return audio;
  const normalized = Buffer.from(audio);
  if (normalized.readUInt32LE(4) === 0xffffffff) normalized.writeUInt32LE(audio.length - 8, 4);
  let offset = 12;
  while (offset + 8 <= audio.length) {
    const chunkSize = audio.readUInt32LE(offset + 4);
    if (chunkSize === 0xffffffff) {
      if (audio.toString('ascii', offset, offset + 4) === 'data')
        normalized.writeUInt32LE(audio.length - offset - 8, offset + 4);
      break;
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }
  return normalized;
}

export function localLanguageOrFallback(
  preferred: string | null | undefined,
  campaignDefault: Language,
): { language: LocalVoiceLanguage; fallbackReason?: string } {
  if (preferred && (localVoiceLanguages as readonly string[]).includes(preferred))
    return { language: preferred as LocalVoiceLanguage };
  if ((localVoiceLanguages as readonly string[]).includes(campaignDefault))
    return {
      language: campaignDefault as LocalVoiceLanguage,
      fallbackReason: preferred
        ? 'unsupported_real_voice_preference'
        : 'missing_real_voice_preference',
    };
  return { language: 'en-IN', fallbackReason: 'unsupported_real_voice_default' };
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
): Promise<Response> {
  const timeoutSignal = AbortSignal.timeout(config.VOICE_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  try {
    return await fetch(url, { ...init, signal: requestSignal });
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error instanceof LocalVoiceError) throw error;
    if (requestSignal.aborted)
      throw new LocalVoiceError('Local voice request timed out', 'LOCAL_VOICE_TIMEOUT');
    throw new LocalVoiceError(
      `Local voice request failed: ${error instanceof Error ? error.message : 'unknown error'}`,
    );
  }
}

export class GroqConversationProvider {
  constructor(
    private readonly baseUrl = config.GROQ_BASE_URL,
    private readonly model = config.GROQ_MODEL,
    private readonly apiKey = config.GROQ_API_KEY,
  ) {}

  async *streamResponse(input: {
    language: LocalVoiceLanguage;
    name: string;
    userText?: string;
    conversationContext?: string;
    signal?: AbortSignal;
  }): AsyncGenerator<string> {
    if (!this.apiKey)
      throw new LocalVoiceError('GROQ_API_KEY is not configured', 'GROQ_API_KEY_MISSING');
    const languageName =
      input.language === 'hi-IN' ? 'Hindi' : input.language === 'te-IN' ? 'Telugu' : 'English';
    const userPrompt =
      input.userText?.trim() ||
      `You have just connected with ${input.name} about their recent enquiry. Open with a brief greeting and ask one targeted question about what they need help with.`;
    const response = await fetchWithTimeout(
      `${this.baseUrl.replace(/\/$/, '')}/chat/completions`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          stream: true,
          temperature: 0.35,
          max_completion_tokens: 80,
          reasoning_effort: 'low',
          messages: [
            {
              role: 'system',
              content: `You are a concise Indian business voice agent calling about a lead's recent enquiry. The only known context is the lead name, the recent enquiry, the user's prior turns, and the user's last message. Reply only in ${languageName}. Use one or two short, natural sentences and respond directly to the user's last message. If they confirm availability, acknowledge it and ask one focused question or state one safe next step. Never invent appointment durations, team names, products, prices, offers, availability, or commitments. If details are missing, say you can help with the enquiry and ask what they would like to know. Avoid generic filler such as "Would you like to hear it?", repeated introductions, markdown, long explanations, and emojis. If the user asks not to be called, acknowledge the opt-out briefly and do not continue the pitch.`,
            },
            {
              role: 'user',
              content: `${input.conversationContext ? `Prior turns:\n${input.conversationContext}\n\n` : ''}Current turn:\n${userPrompt}`,
            },
          ],
        }),
      },
      input.signal,
    );
    if (!response.ok || !response.body) throw providerError(response, 'Groq chat');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        buffer += decoder.decode(next.value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim() || !line.startsWith('data:')) continue;
          const data = line.slice('data:'.length).trim();
          if (data === '[DONE]') return;
          const payload = JSON.parse(data) as {
            choices?: Array<{ delta?: { content?: string } }>;
          };
          const text = payload.choices?.[0]?.delta?.content;
          if (text) yield text;
        }
      }
      if (buffer.trim() && buffer.startsWith('data:')) {
        const data = buffer.slice('data:'.length).trim();
        if (data !== '[DONE]') {
          const payload = JSON.parse(data) as {
            choices?: Array<{ delta?: { content?: string } }>;
          };
          const text = payload.choices?.[0]?.delta?.content;
          if (text) yield text;
        }
      }
    } finally {
      reader.releaseLock();
    }
  }
}

function providerError(response: Response, provider: string): LocalVoiceError {
  if (response.status === 401 || response.status === 403)
    return new LocalVoiceError(`${provider} authentication failed`, 'GROQ_AUTH_ERROR');
  if (response.status === 429) {
    const retryAfter = response.headers.get('retry-after');
    const suffix = retryAfter ? `; retry after ${retryAfter}s` : '';
    return new LocalVoiceError(`${provider} rate limit exceeded${suffix}`, 'GROQ_RATE_LIMIT');
  }
  if (response.status === 408 || response.status >= 500)
    return new LocalVoiceError(`${provider} temporarily unavailable`, 'GROQ_TRANSIENT_ERROR');
  return new LocalVoiceError(`${provider} returned HTTP ${response.status}`, 'GROQ_HTTP_ERROR');
}

export class LocalSpeechBridge {
  constructor(private readonly baseUrl = config.LOCAL_VOICE_SERVICE_URL) {}

  async health(signal?: AbortSignal): Promise<{ ready: boolean; asr: string; tts: string }> {
    const response = await fetchWithTimeout(
      `${this.baseUrl.replace(/\/$/, '')}/health`,
      {},
      signal,
    );
    if (!response.ok)
      throw new LocalVoiceError(
        `Voice bridge returned HTTP ${response.status}`,
        'VOICE_BRIDGE_HTTP_ERROR',
      );
    return (await response.json()) as { ready: boolean; asr: string; tts: string };
  }

  async transcribe(
    audio: Uint8Array,
    language: LocalVoiceLanguage,
    signal?: AbortSignal,
  ): Promise<{ text: string; latencyMs?: number }> {
    const form = new FormData();
    const audioCopy = new Uint8Array(audio.byteLength);
    audioCopy.set(audio);
    form.append('audio', new Blob([audioCopy.buffer]), 'input.wav');
    form.append('language', language);
    const response = await fetchWithTimeout(
      `${this.baseUrl.replace(/\/$/, '')}/asr`,
      { method: 'POST', body: form },
      signal,
    );
    if (!response.ok)
      throw new LocalVoiceError(`ASR bridge returned HTTP ${response.status}`, 'ASR_HTTP_ERROR');
    return (await response.json()) as { text: string; latencyMs?: number };
  }

  async synthesize(
    text: string,
    language: LocalVoiceLanguage,
    signal?: AbortSignal,
  ): Promise<{ audio: Buffer; contentType: string; latencyMs?: number }> {
    const response = await fetchWithTimeout(
      `${this.baseUrl.replace(/\/$/, '')}/tts`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, language }),
      },
      signal,
    );
    if (!response.ok)
      throw new LocalVoiceError(`TTS bridge returned HTTP ${response.status}`, 'TTS_HTTP_ERROR');
    return {
      audio: Buffer.from(await response.arrayBuffer()),
      contentType: response.headers.get('content-type') ?? 'audio/wav',
    };
  }
}

export class GroqSpeechBridge implements SpeechBridge {
  constructor(
    private readonly localSpeech: Pick<SpeechBridge, 'synthesize'> = new LocalSpeechBridge(),
    private readonly baseUrl = config.GROQ_BASE_URL,
    private readonly apiKey = config.GROQ_API_KEY,
  ) {}

  async transcribe(
    audio: Uint8Array,
    language: LocalVoiceLanguage,
    signal?: AbortSignal,
  ): Promise<{ text: string; latencyMs?: number }> {
    if (!this.apiKey)
      throw new LocalVoiceError('GROQ_API_KEY is not configured', 'GROQ_API_KEY_MISSING');
    const audioCopy = new Uint8Array(audio.byteLength);
    audioCopy.set(audio);
    const form = new FormData();
    form.append('file', new Blob([audioCopy.buffer]), 'input.wav');
    form.append('model', config.GROQ_STT_MODEL);
    form.append('language', language.slice(0, 2));
    form.append('response_format', 'json');
    const response = await fetchWithTimeout(
      `${this.baseUrl.replace(/\/$/, '')}/audio/transcriptions`,
      { method: 'POST', headers: { authorization: `Bearer ${this.apiKey}` }, body: form },
      signal,
    );
    if (!response.ok) throw providerError(response, 'Groq transcription');
    const result = (await response.json()) as { text?: string };
    return { text: result.text?.trim() ?? '' };
  }

  async synthesize(
    text: string,
    language: LocalVoiceLanguage,
    signal?: AbortSignal,
  ): Promise<{ audio: Buffer; contentType: string; latencyMs?: number }> {
    if (language !== 'en-IN') return this.localSpeech.synthesize(text, language, signal);
    if (!this.apiKey)
      throw new LocalVoiceError('GROQ_API_KEY is not configured', 'GROQ_API_KEY_MISSING');
    const response = await fetchWithTimeout(
      `${this.baseUrl.replace(/\/$/, '')}/audio/speech`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: config.GROQ_TTS_MODEL,
          voice: config.GROQ_TTS_VOICE,
          input: text,
          response_format: 'wav',
        }),
      },
      signal,
    );
    if (!response.ok) {
      const detail = await response.text();
      if (detail.includes('model_terms_required') || detail.includes('requires terms acceptance'))
        throw new LocalVoiceError(
          'Groq TTS model terms have not been accepted for this organization',
          'GROQ_TTS_TERMS_REQUIRED',
        );
      throw providerError(response, 'Groq speech');
    }
    return {
      audio: normalizeWavHeader(Buffer.from(await response.arrayBuffer())),
      contentType: response.headers.get('content-type') ?? 'audio/wav',
    };
  }
}

export class GroqVoiceRuntime {
  constructor(
    private readonly llm: ConversationProvider = new GroqConversationProvider(),
    private readonly speech: SpeechBridge = new GroqSpeechBridge(),
  ) {}

  async *streamTurn(input: LocalVoiceInput): AsyncGenerator<VoiceEvent> {
    const started = performance.now();
    const turnId = input.turnId ?? '1';
    let selected = conversationLanguage(
      input.preferredLanguage,
      input.defaultLanguage,
      input.userText,
    );
    let language = selected.language;
    let transcript = input.userText?.trim() || undefined;
    let sttFinalizationMs: number | undefined;
    let llmFirstTokenMs: number | undefined;
    let llmCompletionMs: number | undefined;
    let ttsFirstAudioMs: number | undefined;
    let endToEndFirstAudioMs: number | undefined;
    let speechErrorCode: string | undefined;
    const cancelled = (): VoiceEvent => ({
      type: 'cancelled',
      turnId,
      language,
      provider: 'groq-cloud',
      latencyMs: Math.round(performance.now() - started),
      metrics: {
        simulated: false,
        turnDurationMs: Math.round(performance.now() - started),
        cancellationMs: Math.round(performance.now() - started),
      },
    });
    if (input.audio) {
      const sttStarted = performance.now();
      const result = await this.speech.transcribe(input.audio, language, input.signal);
      transcript = result.text.trim();
      selected = conversationLanguage(input.preferredLanguage, input.defaultLanguage, transcript);
      language = selected.language;
      sttFinalizationMs = result.latencyMs ?? Math.round(performance.now() - sttStarted);
      yield {
        type: 'final_transcript',
        turnId,
        text: transcript,
        language,
        provider: 'groq-cloud',
        latencyMs: Math.round(performance.now() - started),
      };
    }
    if (input.signal?.aborted) {
      yield cancelled();
      return;
    }
    const intent = intentFromMockText(transcript ?? '');
    let responseText = '';
    if (intent === 'opt_out') responseText = copy[language].optOut;
    else if (intent === 'goodbye') responseText = copy[language].goodbye;
    else {
      const llmStarted = performance.now();
      for await (const chunk of this.llm.streamResponse({
        language,
        name: input.name,
        userText: transcript,
        signal: input.signal,
      })) {
        if (input.signal?.aborted) {
          yield cancelled();
          return;
        }
        if (llmFirstTokenMs === undefined)
          llmFirstTokenMs = Math.round(performance.now() - llmStarted);
        responseText += chunk;
        yield {
          type: 'response_chunk',
          turnId,
          text: chunk,
          language,
          provider: 'groq-cloud',
          latencyMs: Math.round(performance.now() - started),
        };
      }
      llmCompletionMs = Math.round(performance.now() - llmStarted);
      if (!responseText.trim()) responseText = copy[language].followUp;
    }
    if (intent === 'opt_out' || intent === 'goodbye')
      yield {
        type: 'response_chunk',
        turnId,
        text: responseText,
        language,
        provider: 'groq-cloud',
        latencyMs: Math.round(performance.now() - started),
      };
    if (input.signal?.aborted) {
      yield cancelled();
      return;
    }

    const audioSentences = responseText.match(/[^.!?。！？]+[.!?。！？]+|[^.!?。！？]+$/g) ?? [
      responseText,
    ];
    const sentenceParts =
      responseText.match(
        /[^.!?\u3002\uFF01\uFF1F]+[.!?\u3002\uFF01\uFF1F]+|[^.!?\u3002\uFF01\uFF1F]+$/g,
      ) ?? audioSentences;
    for (const sentence of sentenceParts) {
      const trimmed = sentence.trim();
      if (!trimmed) continue;
      if (input.signal?.aborted) {
        yield cancelled();
        return;
      }
      const ttsStarted = performance.now();
      try {
        const audio = await this.speech.synthesize(trimmed, language, input.signal);
        const ttsLatency = Math.round(performance.now() - ttsStarted);
        if (ttsFirstAudioMs === undefined) {
          ttsFirstAudioMs = ttsLatency;
          endToEndFirstAudioMs = Math.round(performance.now() - started);
        }
        if (input.signal?.aborted) {
          yield cancelled();
          return;
        }
        yield {
          type: 'tts_chunk',
          turnId,
          text: trimmed,
          audioBase64: audio.audio.toString('base64'),
          language,
          provider: 'groq-cloud',
          latencyMs: Math.round(performance.now() - started),
        };
      } catch (error) {
        if (input.signal?.aborted) {
          yield cancelled();
          return;
        }
        speechErrorCode = error instanceof LocalVoiceError ? error.code : 'TTS_ERROR';
      }
    }
    const turnDurationMs = Math.round(performance.now() - started);
    yield {
      type: 'completed',
      turnId,
      language,
      provider: 'groq-cloud',
      latencyMs: turnDurationMs,
      errorCode: speechErrorCode,
      metrics: {
        simulated: false,
        turnDurationMs,
        sttFinalizationMs,
        llmFirstTokenMs,
        llmCompletionMs,
        ttsFirstAudioMs,
        endToEndFirstAudioMs,
      },
    };
  }
}

/** Backwards-compatible name for callers that used the pre-Groq local runtime. */
export const LocalVoiceRuntime = GroqVoiceRuntime;

export async function collectVoiceTurn(
  runtime: AsyncIterable<VoiceEvent>,
  languageInput: {
    preferredLanguage?: string | null;
    campaignDefault: Language;
    userText?: string;
  },
): Promise<VoiceTurnResult> {
  const events: VoiceEvent[] = [];
  for await (const event of runtime) events.push(event);
  const finalTranscript = events
    .slice()
    .reverse()
    .find((event) => event.type === 'final_transcript')?.text;
  const responseText = events
    .filter((event) => event.type === 'response_chunk')
    .map((event) => event.text ?? '')
    .join('');
  const completed = events
    .slice()
    .reverse()
    .find((event) => event.type === 'completed');
  const selected = conversationLanguage(
    languageInput.preferredLanguage,
    languageInput.campaignDefault,
    finalTranscript ?? languageInput.userText,
  );
  const selectedLanguage: Language =
    completed?.language ??
    events
      .slice()
      .reverse()
      .find((event) => event.language)?.language ??
    selected.language;
  const fallbackReason = selected.fallbackReason;
  return {
    provider: 'groq-cloud',
    language: selectedLanguage,
    fallbackReason,
    transcript: finalTranscript,
    responseText,
    events,
    metrics: completed?.metrics ?? { simulated: false, turnDurationMs: 0 },
    errorCode: completed?.errorCode,
  };
}
