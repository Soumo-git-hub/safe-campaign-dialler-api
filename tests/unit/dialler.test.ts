import { describe, expect, it } from 'vitest';
import { FakeDiallerProvider, ProviderError } from '../../src/modules/dialler.js';

describe('fake dialler', () => {
  it('supports deterministic busy then success scenarios and idempotent placement', async () => {
    const provider = new FakeDiallerProvider({ latencyMs: 0, durationSeconds: 3 });
    provider.setScenario('+919000000001', ['busy', 'answered']);
    await expect(
      provider.placeCall({ attemptId: 'a1', phoneNumber: '+919000000001', maxDurationSeconds: 5 }),
    ).rejects.toBeInstanceOf(ProviderError);
    const placed = await provider.placeCall({
      attemptId: 'a1',
      phoneNumber: '+919000000001',
      maxDurationSeconds: 5,
    });
    expect(
      await provider.placeCall({
        attemptId: 'a1',
        phoneNumber: '+919000000001',
        maxDurationSeconds: 5,
      }),
    ).toEqual(placed);
    expect(placed.durationSeconds).toBe(3);
  });
});
