import { transaction } from '../db.js';
import type { VoiceMetrics } from './voice.js';

const metricNames: Array<[keyof VoiceMetrics, string]> = [
  ['sttFinalizationMs', 'stt_finalization'],
  ['llmFirstTokenMs', 'llm_first_token'],
  ['llmCompletionMs', 'llm_completion'],
  ['ttsFirstAudioMs', 'tts_first_audio'],
  ['endToEndFirstAudioMs', 'end_to_end_first_audio'],
  ['cancellationMs', 'cancellation'],
];

export async function recordVoiceMetrics(
  workspaceId: string,
  turnId: string,
  metrics: VoiceMetrics,
): Promise<void> {
  await transaction(async (client) => {
    for (const [field, eventType] of metricNames) {
      const latencyMs = metrics[field];
      if (typeof latencyMs !== 'number' || !Number.isFinite(latencyMs) || latencyMs < 0) continue;
      await client.query(
        `INSERT INTO voice_events(workspace_id,turn_id,event_type,latency_ms,simulated)
         VALUES($1,$2,$3,$4,$5)`,
        [workspaceId, turnId, eventType, Math.round(latencyMs), metrics.simulated],
      );
    }
  });
}
