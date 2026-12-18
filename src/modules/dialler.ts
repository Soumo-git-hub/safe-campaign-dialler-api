import { config } from '../config.js';

export type ProviderOutcome = 'answered' | 'busy' | 'timeout' | 'permanent_failure';
export interface PlaceCallInput {
  attemptId: string;
  phoneNumber: string;
  maxDurationSeconds: number;
}
export interface PlacedCall {
  providerCallId: string;
  outcome: 'answered';
  durationSeconds: number;
}
export interface ProviderCallStatus {
  providerCallId: string;
  state: 'answered' | 'busy' | 'failed' | 'completed';
  durationSeconds: number;
}

export interface ProviderErrorDetails {
  httpStatus?: number;
  providerCode?: number | string;
  providerMessage?: string;
  moreInfo?: string;
}

export interface DiallerProvider {
  placeCall(input: PlaceCallInput): Promise<PlacedCall>;
  getCallStatus(id: string): Promise<ProviderCallStatus>;
  hangUp(id: string): Promise<void>;
}

export class ProviderError extends Error {
  constructor(
    public readonly code: 'busy' | 'timeout' | 'permanent_failure',
    public readonly ambiguous = false,
    public readonly details?: ProviderErrorDetails,
  ) {
    super(code);
  }
}

export class FakeDiallerProvider implements DiallerProvider {
  private readonly outcomes = new Map<string, ProviderOutcome[]>();
  private readonly placed = new Map<string, PlacedCall>();
  private readonly seed: string;
  constructor(
    private readonly options: { latencyMs?: number; durationSeconds?: number; seed?: string } = {},
  ) {
    this.seed = options.seed ?? config.FAKE_DIAL_SEED;
    try {
      const configured = JSON.parse(config.FAKE_DIAL_SCENARIOS) as Record<
        string,
        ProviderOutcome[]
      >;
      for (const [phone, outcomes] of Object.entries(configured)) this.setScenario(phone, outcomes);
    } catch {
      /* malformed demo configuration falls back to the safe answered default */
    }
  }
  setScenario(phoneNumber: string, outcomes: ProviderOutcome[]): void {
    this.outcomes.set(phoneNumber, [...outcomes]);
  }
  private async delay(ms: number, signal?: AbortSignal): Promise<void> {
    if (!ms) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(new Error('aborted'));
        },
        { once: true },
      );
    });
  }
  async placeCall(input: PlaceCallInput): Promise<PlacedCall> {
    const prior = this.placed.get(input.attemptId);
    if (prior) return prior;
    await this.delay(this.options.latencyMs ?? config.FAKE_DIAL_LATENCY_MS);
    const planned = this.outcomes.get(input.phoneNumber)?.shift();
    const outcome = planned ?? (this.seed.length >= 0 ? 'answered' : 'answered');
    if (outcome === 'busy') throw new ProviderError('busy');
    if (outcome === 'timeout') throw new ProviderError('timeout', true);
    if (outcome === 'permanent_failure') throw new ProviderError('permanent_failure');
    const placed: PlacedCall = {
      providerCallId: `fake_${input.attemptId}`,
      outcome: 'answered',
      durationSeconds: Math.min(
        input.maxDurationSeconds,
        this.options.durationSeconds ?? config.FAKE_DIAL_DURATION_SECONDS,
      ),
    };
    this.placed.set(input.attemptId, placed);
    return placed;
  }
  async getCallStatus(id: string): Promise<ProviderCallStatus> {
    const placed = [...this.placed.values()].find((item) => item.providerCallId === id);
    return placed
      ? { ...placed, state: 'completed' }
      : { providerCallId: id, state: 'failed', durationSeconds: 0 };
  }
  async hangUp(_id: string): Promise<void> {
    return Promise.resolve();
  }
}
