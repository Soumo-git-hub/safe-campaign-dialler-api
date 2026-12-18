import { config } from '../config.js';
import {
  intentFromMockText,
  mockConversation,
  selectGreeting,
  type VoiceEvent,
  type VoiceIntent,
  type VoiceMetrics,
  type VoiceProvider,
} from './voice.js';
import {
  collectVoiceTurn,
  LocalVoiceRuntime,
  type LocalVoiceInput,
  type VoiceTurnResult,
} from './local-voice.js';
import type { Language } from './languages.js';

export interface VoiceTurnInput {
  name: string;
  preferredLanguage?: string | null;
  defaultLanguage: Language;
  userText?: string;
  conversationContext?: string;
  audio?: Uint8Array;
  turnId?: string;
  mode?: 'mock' | 'groq' | 'local';
  signal?: AbortSignal;
}

export interface VoiceTurn extends VoiceTurnResult {
  intent: VoiceIntent;
  provider: VoiceProvider;
}

function metricsFromEvents(events: VoiceEvent[], simulated: boolean): VoiceMetrics {
  const completed = events
    .slice()
    .reverse()
    .find((event) => event.type === 'completed');
  const cancelled = events
    .slice()
    .reverse()
    .find((event) => event.type === 'cancelled');
  return (
    completed?.metrics ??
    cancelled?.metrics ?? {
      simulated,
      turnDurationMs: events.at(-1)?.latencyMs ?? 0,
    }
  );
}

async function collectMock(input: VoiceTurnInput, fallbackReason?: string): Promise<VoiceTurn> {
  const events: VoiceEvent[] = [];
  for await (const event of mockConversation({
    ...input,
    preferredLanguage: input.preferredLanguage ?? undefined,
  }))
    events.push(event);
  const greeting = selectGreeting(input.name, input.preferredLanguage, input.defaultLanguage);
  const transcript = events
    .slice()
    .reverse()
    .find((event) => event.type === 'final_transcript')?.text;
  const responseText = events
    .filter((event) => event.type === 'response_chunk')
    .map((event) => event.text ?? '')
    .join('');
  return {
    provider: 'mock',
    language: greeting.language,
    fallbackReason,
    transcript,
    responseText,
    events,
    metrics: metricsFromEvents(events, true),
    intent: intentFromMockText(transcript ?? input.userText ?? ''),
  };
}

function isCancellation(error: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true || (error instanceof Error && error.name === 'AbortError');
}

export async function runVoiceTurn(
  input: VoiceTurnInput,
  localRuntime = new LocalVoiceRuntime(),
): Promise<VoiceTurn> {
  const mode = input.mode ?? config.VOICE_MODE;
  if (mode === 'mock') return collectMock(input);
  try {
    const localInput: LocalVoiceInput = { ...input, defaultLanguage: input.defaultLanguage };
    const result = await collectVoiceTurn(localRuntime.streamTurn(localInput), {
      preferredLanguage: input.preferredLanguage,
      campaignDefault: input.defaultLanguage,
      userText: input.userText,
    });
    const transcript = result.transcript;
    return {
      ...result,
      intent: intentFromMockText(transcript ?? input.userText ?? ''),
      provider: 'groq-cloud',
    };
  } catch (error) {
    if (isCancellation(error, input.signal)) throw error;
    const reason = error instanceof Error ? error.message : 'groq_voice_unavailable';
    return collectMock(input, `groq_voice_fallback:${reason.slice(0, 160)}`);
  }
}

/** One active turn per session. Starting a new turn cancels the previous one (barge-in). */
export class VoiceSession {
  private active?: AbortController;

  constructor(private readonly localRuntime = new LocalVoiceRuntime()) {}

  async run(input: VoiceTurnInput): Promise<VoiceTurn> {
    this.active?.abort('barge-in');
    const controller = new AbortController();
    this.active = controller;
    const signal = input.signal
      ? AbortSignal.any([input.signal, controller.signal])
      : controller.signal;
    try {
      return await runVoiceTurn({ ...input, signal }, this.localRuntime);
    } finally {
      if (this.active === controller) this.active = undefined;
    }
  }

  cancel(): void {
    this.active?.abort('cancelled');
  }
}
