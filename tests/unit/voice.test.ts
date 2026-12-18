import { describe, expect, it } from 'vitest';
import {
  intentFromMockText,
  mockConversation,
  selectGreeting,
  type VoiceEvent,
} from '../../src/modules/voice.js';

describe('voice simulation', () => {
  it('uses a supported lead preference before campaign default', () => {
    expect(selectGreeting('Amit', 'hi-IN', 'en-IN').language).toBe('hi-IN');
    expect(selectGreeting('Amit', 'xx-IN', 'bn-IN').fallbackReason).toBe(
      'unsupported_lead_preference',
    );
  });

  it('keeps Hindi, Telugu and a neutral Bengali greeting in Unicode', () => {
    expect(selectGreeting('\u092e\u093e\u092f\u093e', 'hi-IN', 'en-IN').text).toContain(
      '\u0928\u092e\u0938\u094d\u0924\u0947',
    );
    expect(selectGreeting('\u0c2e\u093e\u092f\u093e', 'te-IN', 'en-IN').text).toContain(
      '\u0c28\u0c2e\u0c38\u0c4d\u0c15\u0c3e\u0c30\u0c02',
    );
    expect(selectGreeting('\u09ae\u09be\u09af\u09be', 'bn-IN', 'en-IN').text).toContain(
      '\u09a8\u09ae\u09b8\u09cd\u0995\u09be\u09b0',
    );
  });

  it('handles English, Hindi and Telugu opt-out phrases', () => {
    expect(intentFromMockText('please do not call me')).toBe('opt_out');
    expect(intentFromMockText('\u0915\u0949\u0932 \u092e\u0924 \u0915\u0930\u0928\u093e')).toBe(
      'opt_out',
    );
    expect(
      intentFromMockText('\u0c15\u0c3e\u0c32\u094d \u0c1a\u0c47\u0c2f\u0c15\u0902\u0c21\u0c3f'),
    ).toBe('opt_out');
  });

  it('emits an opt-out response and completed metrics', async () => {
    const events: VoiceEvent[] = [];
    for await (const event of mockConversation({
      name: 'Amit',
      preferredLanguage: 'hi-IN',
      defaultLanguage: 'en-IN',
      userText: '\u0915\u0949\u0932 \u092e\u0924 \u0915\u0930\u0928\u093e',
    }))
      events.push(event);
    expect(
      events.some((event) =>
        event.text?.includes('\u0926\u094b\u092c\u093e\u0930\u093e \u0915\u0949\u0932 \u0928'),
      ),
    ).toBe(true);
    expect(events.at(-1)?.metrics?.simulated).toBe(true);
  });

  it('cancels before producing a response when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const events: VoiceEvent[] = [];
    for await (const event of mockConversation({
      name: 'Amit',
      defaultLanguage: 'en-IN',
      signal: controller.signal,
    }))
      events.push(event);
    expect(events.map((event) => event.type)).toEqual(['cancelled']);
  });
});
