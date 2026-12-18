import { mkdir, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runVoiceTurn } from '../src/modules/voice-service.js';

const execFileAsync = promisify(execFile);

const result = await runVoiceTurn({
  name: 'Amit',
  preferredLanguage: process.env.VOICE_DEMO_LANGUAGE ?? 'en-IN',
  defaultLanguage: 'en-IN',
  userText:
    process.env.VOICE_DEMO_TEXT ??
    'Yes, I am available. Please share the next step for my recent enquiry.',
  mode: 'groq',
});

console.log(
  JSON.stringify(
    {
      provider: result.provider,
      language: result.language,
      fallbackReason: result.fallbackReason,
      errorCode: result.errorCode,
      intent: result.intent,
      responseText: result.responseText,
      metrics: result.metrics,
      eventTypes: result.events.map((event) => event.type),
    },
    null,
    2,
  ),
);

const audioEvent = result.events.find((event) => event.type === 'tts_chunk' && event.audioBase64);
if (!audioEvent?.audioBase64) {
  if (result.provider === 'groq-cloud' && result.language === 'en-IN') {
    if (result.errorCode === 'GROQ_TTS_TERMS_REQUIRED')
      console.log(
        'Groq text completed, but Orpheus English TTS requires organization terms acceptance at https://console.groq.com/playground?model=canopylabs%2Forpheus-v1-english.',
      );
    else
      console.log(
        `Groq text completed, but English audio synthesis was unavailable${result.errorCode ? ` (${result.errorCode})` : ''}.`,
      );
  } else if (result.language === 'hi-IN' || result.language === 'te-IN') {
    console.log(
      `Text completed for ${result.language}; audio requires the running voice-local bridge and its configured model.`,
    );
  } else {
    console.log('No audio was produced. Groq text or mock fallback remains available safely.');
  }
  process.exit(0);
}

const outputPath = 'artifacts/voice-demo.wav';
await mkdir('artifacts', { recursive: true });
await writeFile(outputPath, Buffer.from(audioEvent.audioBase64, 'base64'));
console.log(`Wrote ${outputPath}`);

if (process.env.VOICE_PLAY !== 'true') {
  console.log('Set VOICE_PLAY=true to play the WAV on Windows when audio hardware is available.');
  process.exit(0);
}

if (process.platform === 'win32') {
  await execFileAsync('powershell.exe', [
    '-NoProfile',
    '-Command',
    `$player = New-Object System.Media.SoundPlayer (Resolve-Path '${outputPath}'); $player.PlaySync()`,
  ]);
} else {
  console.log(`Play ${outputPath} with the local audio player for your operating system.`);
}
