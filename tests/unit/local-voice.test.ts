import { describe, expect, it, vi } from 'vitest';
import {
  conversationLanguage,
  GroqConversationProvider,
  GroqSpeechBridge,
  GroqVoiceRuntime,
  LocalVoiceError,
  normalizeWavHeader,
  type ConversationProvider,
  type SpeechBridge,
} from '../../src/modules/local-voice.js';
import { runVoiceTurn, VoiceSession } from '../../src/modules/voice-service.js';

class FakeConversation implements ConversationProvider {
  async *streamResponse(): AsyncGenerator<string> {
    yield '\u092f\u0939 \u090f\u0915 \u091b\u094b\u091f\u093e \u0909\u0924\u094d\u0924\u0930 \u0939\u0948\u0964';
  }
}

class FakeSpeech implements SpeechBridge {
  async transcribe(): Promise<{ text: string; latencyMs: number }> {
    return { text: '\u0939\u093e\u0901, \u092c\u0924\u093e\u0907\u090f\u0964', latencyMs: 4 };
  }

  async synthesize(): Promise<{ audio: Buffer; contentType: string; latencyMs: number }> {
    return { audio: Buffer.from('wav'), contentType: 'audio/wav', latencyMs: 5 };
  }
}

describe('Groq voice adapter', () => {
  it('normalizes Groq streaming WAV size sentinels without changing audio bytes', () => {
    const wav = Buffer.alloc(44 + 4);
    wav.write('RIFF', 0, 'ascii');
    wav.writeUInt32LE(0xffffffff, 4);
    wav.write('WAVE', 8, 'ascii');
    wav.write('fmt ', 12, 'ascii');
    wav.writeUInt32LE(16, 16);
    wav.write('data', 36, 'ascii');
    wav.writeUInt32LE(0xffffffff, 40);
    wav.writeUInt32LE(0x11223344, 44);
    const normalized = normalizeWavHeader(wav);
    expect(normalized.readUInt32LE(4)).toBe(wav.length - 8);
    expect(normalized.readUInt32LE(40)).toBe(4);
    expect(normalized.subarray(44).equals(wav.subarray(44))).toBe(true);
  });

  it('streams a Hindi response and records real-provider metrics', async () => {
    const runtime = new GroqVoiceRuntime(new FakeConversation(), new FakeSpeech());
    const result = await runVoiceTurn(
      { name: 'Amit', preferredLanguage: 'hi-IN', defaultLanguage: 'en-IN', mode: 'groq' },
      runtime,
    );
    expect(result.provider).toBe('groq-cloud');
    expect(result.language).toBe('hi-IN');
    expect(result.responseText).toContain(
      '\u091b\u094b\u091f\u093e \u0909\u0924\u094d\u0924\u0930',
    );
    expect(result.events.map((event) => event.type)).toContain('tts_chunk');
    expect(result.metrics.simulated).toBe(false);
    expect(result.metrics.llmFirstTokenMs).toBeTypeOf('number');
  });

  it('uses mock fallback when Groq is unavailable', async () => {
    const failing = {
      async *streamTurn(): AsyncGenerator<never> {
        throw new Error('Groq is unavailable');
      },
    } as unknown as GroqVoiceRuntime;
    const result = await runVoiceTurn(
      { name: 'Amit', preferredLanguage: 'te-IN', defaultLanguage: 'en-IN', mode: 'groq' },
      failing,
    );
    expect(result.provider).toBe('mock');
    expect(result.fallbackReason).toContain('groq_voice_fallback');
    expect(result.language).toBe('te-IN');
  });

  it('selects a supported language switch and safely falls back unsupported locales', () => {
    expect(conversationLanguage('bn-IN', 'en-IN')).toEqual({
      language: 'en-IN',
      fallbackReason: 'unsupported_real_voice_preference',
    });
    expect(conversationLanguage('hi-IN', 'en-IN', 'Please respond in Telugu')).toEqual({
      language: 'te-IN',
      fallbackReason: 'language_switched_by_user',
    });
  });

  it('routes English synthesis to Groq and Indic synthesis to the local bridge', async () => {
    const localSynthesis = vi.fn().mockResolvedValue({
      audio: Buffer.from('indic-wav'),
      contentType: 'audio/wav',
      latencyMs: 12,
    });
    const localSpeech = { synthesize: localSynthesis } as unknown as SpeechBridge;
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(Buffer.from('groq-wav'), { headers: { 'content-type': 'audio/wav' } }),
      );
    vi.stubGlobal('fetch', fetchMock);
    try {
      const bridge = new GroqSpeechBridge(
        localSpeech,
        'https://api.groq.test/openai/v1',
        'test-key',
      );
      const english = await bridge.synthesize('Thanks, Amit.', 'en-IN');
      const hindi = await bridge.synthesize('\u0927\u0928\u094d\u092f\u0935\u093e\u0926', 'hi-IN');
      expect(english.audio.toString()).toBe('groq-wav');
      expect(hindi.audio.toString()).toBe('indic-wav');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(localSynthesis).toHaveBeenCalledWith(
        '\u0927\u0928\u094d\u092f\u0935\u093e\u0926',
        'hi-IN',
        undefined,
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reports unavailable TTS without discarding the Groq text response', async () => {
    const speech = {
      async synthesize(): Promise<never> {
        throw new LocalVoiceError('bridge unavailable', 'TTS_HTTP_ERROR');
      },
    } as unknown as SpeechBridge;
    const runtime = new GroqVoiceRuntime(new FakeConversation(), speech);
    const result = await runVoiceTurn(
      { name: 'Amit', preferredLanguage: 'en-IN', defaultLanguage: 'en-IN', mode: 'groq' },
      runtime,
    );
    expect(result.provider).toBe('groq-cloud');
    expect(result.responseText).toContain('\u091b\u094b\u091f\u093e');
    expect(result.errorCode).toBe('TTS_HTTP_ERROR');
    expect(result.events.some((event) => event.type === 'tts_chunk')).toBe(false);
  });

  it('classifies Groq Orpheus terms acceptance as an actionable audio failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            '{"error":{"code":"model_terms_required","message":"requires terms acceptance"}}',
            { status: 400 },
          ),
        ),
    );
    try {
      const bridge = new GroqSpeechBridge(
        { synthesize: vi.fn() } as unknown as SpeechBridge,
        'https://api.groq.test/openai/v1',
        'test-key',
      );
      await expect(bridge.synthesize('Hello', 'en-IN')).rejects.toMatchObject({
        code: 'GROQ_TTS_TERMS_REQUIRED',
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('streams Groq SSE deltas with the configured model and bearer token', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(
          'data: {"choices":[{"delta":{"content":"Namaste"}}]}\n\ndata: {"choices":[{"delta":{"content":"!"}}]}\n\ndata: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    try {
      const provider = new GroqConversationProvider(
        'https://api.groq.test/openai/v1',
        'openai/gpt-oss-20b',
        'test-key',
      );
      const chunks: string[] = [];
      for await (const chunk of provider.streamResponse({
        language: 'en-IN',
        name: 'Amit',
        userText: 'Hello',
      }))
        chunks.push(chunk);
      expect(chunks).toEqual(['Namaste', '!']);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://api.groq.test/openai/v1/chat/completions');
      expect(init.headers).toMatchObject({ authorization: 'Bearer test-key' });
      expect(JSON.parse(String(init.body))).toMatchObject({
        model: 'openai/gpt-oss-20b',
        stream: true,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('propagates AbortSignal cancellation to an in-flight Groq request', async () => {
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
      const signal = init.signal;
      return await new Promise<Response>((_resolve, reject) => {
        if (signal?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
          once: true,
        });
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const controller = new AbortController();
      const provider = new GroqConversationProvider(
        'https://api.groq.test/openai/v1',
        'openai/gpt-oss-20b',
        'test-key',
      );
      const pending = provider
        .streamResponse({ language: 'en-IN', name: 'Amit', signal: controller.signal })
        .next();
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('classifies Groq rate limits and preserves retry guidance', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response('rate limited', { status: 429, headers: { 'retry-after': '2' } }),
        ),
    );
    try {
      const provider = new GroqConversationProvider(
        'https://api.groq.test/openai/v1',
        'openai/gpt-oss-20b',
        'test-key',
      );
      await expect(
        provider.streamResponse({ language: 'en-IN', name: 'Amit' }).next(),
      ).rejects.toMatchObject({ code: 'GROQ_RATE_LIMIT' } satisfies Partial<LocalVoiceError>);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps each session turn isolated for barge-in', async () => {
    const session = new VoiceSession(
      new GroqVoiceRuntime(new FakeConversation(), new FakeSpeech()),
    );
    const first = await session.run({
      name: 'Amit',
      defaultLanguage: 'en-IN',
      mode: 'mock',
      turnId: '1',
    });
    const second = await session.run({
      name: 'Amit',
      defaultLanguage: 'en-IN',
      mode: 'mock',
      turnId: '2',
    });
    expect(first.events.some((event) => event.turnId === '1')).toBe(true);
    expect(second.events.every((event) => event.turnId === '2')).toBe(true);
  });
});
