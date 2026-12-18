import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import express, { type Request } from 'express';
import { config } from '../config.js';
import { query, transaction } from '../db.js';
import { normalizePhone } from '../common/phone.js';
import { runVoiceTurn } from './voice-service.js';
import {
  FakeDiallerProvider,
  ProviderError,
  type ProviderErrorDetails,
  type DiallerProvider,
  type PlaceCallInput,
  type PlacedCall,
  type ProviderCallStatus,
} from './dialler.js';
import type { Language } from './languages.js';

interface CallContext {
  attemptId: string;
  callId: string;
  workspaceId: string;
  name: string;
  phoneNumber: string;
  preferredLanguage: Language | null;
  defaultLanguage: Language;
  maxCallDurationSeconds: number;
}

interface VoiceSession extends CallContext {
  callSid: string;
  startedAt: number;
  turnNumber: number;
  history: string[];
}

interface StoredAudio {
  audio: Buffer;
  contentType: string;
  expiresAt: number;
}

const sessions = new Map<string, VoiceSession>();
const audioFiles = new Map<string, StoredAudio>();

function requireTwilioConfig(): {
  accountSid: string;
  authToken: string;
  fromNumber: string;
  webhookBaseUrl: string;
} {
  const accountSid = config.TWILIO_ACCOUNT_SID;
  const authToken = config.TWILIO_AUTH_TOKEN;
  const fromNumber = config.TWILIO_FROM_NUMBER;
  const webhookBaseUrl = config.TWILIO_WEBHOOK_BASE_URL;
  if (!accountSid || !authToken || !fromNumber || !webhookBaseUrl)
    throw new Error(
      'DIALER_PROVIDER=twilio requires TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER and TWILIO_WEBHOOK_BASE_URL',
    );
  return { accountSid, authToken, fromNumber, webhookBaseUrl: webhookBaseUrl.replace(/\/$/, '') };
}

function twilioApiUrl(accountSid: string, path: string): string {
  return `https://api.twilio.com/2010-04-01/Accounts/${accountSid}${path}`;
}

function basicAuth(accountSid: string, authToken: string): string {
  return `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`;
}

async function twilioRequest(
  url: string,
  auth: string,
  init: RequestInit = {},
): Promise<globalThis.Response> {
  return fetch(url, {
    ...init,
    headers: { authorization: auth, ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(10_000),
  });
}

async function twilioErrorDetails(response: Response): Promise<ProviderErrorDetails> {
  const details: ProviderErrorDetails = { httpStatus: response.status };
  try {
    const body = (await response.json()) as {
      code?: number | string;
      message?: string;
      more_info?: string;
    };
    details.providerCode = body.code;
    details.providerMessage = body.message;
    details.moreInfo = body.more_info;
  } catch {
    // Preserve the HTTP status even when Twilio returns a non-JSON error body.
  }
  return details;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export class TwilioDiallerProvider implements DiallerProvider {
  async placeCall(input: PlaceCallInput): Promise<PlacedCall> {
    const { accountSid, authToken, fromNumber, webhookBaseUrl } = requireTwilioConfig();
    const auth = basicAuth(accountSid, authToken);
    const callbackBase = `${webhookBaseUrl}/v1/twilio/voice`;
    const form = new URLSearchParams({
      To: input.phoneNumber,
      From: fromNumber,
      Url: `${callbackBase}/answer?attemptId=${encodeURIComponent(input.attemptId)}`,
      Method: 'POST',
      StatusCallback: `${callbackBase}/status?attemptId=${encodeURIComponent(input.attemptId)}`,
      StatusCallbackMethod: 'POST',
      StatusCallbackEvent: 'initiated ringing answered completed',
    });
    let response: Response;
    try {
      response = await twilioRequest(twilioApiUrl(accountSid, '/Calls.json'), auth, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form,
      });
    } catch {
      throw new ProviderError('timeout', true);
    }
    if (!response.ok) {
      const details = await twilioErrorDetails(response);
      throw new ProviderError(
        response.status >= 500 ? 'timeout' : 'permanent_failure',
        response.status >= 500,
        details,
      );
    }
    const created = (await response.json()) as { sid?: string };
    if (!created.sid) throw new ProviderError('permanent_failure');

    const deadline = Date.now() + Math.max(30, input.maxDurationSeconds + 30) * 1000;
    while (Date.now() < deadline) {
      const status = await this.getCallStatus(created.sid);
      if (status.state === 'completed')
        return {
          providerCallId: created.sid,
          outcome: 'answered',
          durationSeconds: Math.min(input.maxDurationSeconds, status.durationSeconds),
        };
      if (status.state === 'busy') throw new ProviderError('busy');
      if (status.state === 'failed') throw new ProviderError('permanent_failure');
      await delay(1_000);
    }
    await this.hangUp(created.sid);
    throw new ProviderError('timeout', true);
  }

  async getCallStatus(providerCallId: string): Promise<ProviderCallStatus> {
    const { accountSid, authToken } = requireTwilioConfig();
    const response = await twilioRequest(
      twilioApiUrl(accountSid, `/Calls/${encodeURIComponent(providerCallId)}.json`),
      basicAuth(accountSid, authToken),
    );
    if (!response.ok) return { providerCallId, state: 'failed', durationSeconds: 0 };
    const body = (await response.json()) as { status?: string; duration?: string | null };
    const durationSeconds = Number(body.duration ?? 0) || 0;
    if (body.status === 'completed') return { providerCallId, state: 'completed', durationSeconds };
    if (body.status === 'busy' || body.status === 'no-answer')
      return { providerCallId, state: 'busy', durationSeconds };
    if (body.status === 'failed' || body.status === 'canceled')
      return { providerCallId, state: 'failed', durationSeconds };
    return { providerCallId, state: 'answered', durationSeconds };
  }

  async hangUp(providerCallId: string): Promise<void> {
    const { accountSid, authToken } = requireTwilioConfig();
    await twilioRequest(
      twilioApiUrl(accountSid, `/Calls/${encodeURIComponent(providerCallId)}.json`),
      basicAuth(accountSid, authToken),
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ Status: 'completed' }),
      },
    );
  }
}

export function createDiallerProvider(): DiallerProvider {
  if (config.DIALER_PROVIDER === 'twilio') {
    requireTwilioConfig();
    return new TwilioDiallerProvider();
  }
  return new FakeDiallerProvider();
}

function xmlEscape(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function twimlResponse(body: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`;
}

function hangupXml(): string {
  return twimlResponse('<Hangup/>');
}

function publicUrl(path: string): string {
  const { webhookBaseUrl } = requireTwilioConfig();
  return `${webhookBaseUrl}${path}`;
}

function validateWebhook(req: Request): void {
  if (!config.TWILIO_VALIDATE_WEBHOOKS) return;
  const authToken = config.TWILIO_AUTH_TOKEN;
  const baseUrl = config.TWILIO_WEBHOOK_BASE_URL;
  const signature = req.header('x-twilio-signature');
  if (!authToken || !baseUrl || !signature) throw new Error('invalid Twilio webhook signature');
  const values = Object.keys(req.body as Record<string, unknown>)
    .sort()
    .map((key) => `${key}${String((req.body as Record<string, unknown>)[key])}`)
    .join('');
  const expected = createHmac('sha1', authToken)
    .update(`${baseUrl.replace(/\/$/, '')}${req.originalUrl}${values}`)
    .digest('base64');
  const actualBytes = Buffer.from(signature);
  const expectedBytes = Buffer.from(expected);
  if (actualBytes.length !== expectedBytes.length || !timingSafeEqual(actualBytes, expectedBytes))
    throw new Error('invalid Twilio webhook signature');
}

async function callContext(attemptId: string): Promise<CallContext> {
  const row = (
    await query<any>(
      `SELECT a.id AS attempt_id,c.id AS call_id,c.workspace_id,l.name,l.phone_number,
       l.preferred_language,ca.default_language,ca.max_call_duration_seconds
       FROM call_attempts a JOIN calls c ON c.id=a.call_id
       JOIN leads l ON l.id=c.lead_id JOIN campaigns ca ON ca.id=c.campaign_id
       WHERE a.id=$1`,
      [attemptId],
    )
  ).rows[0];
  if (!row) throw new Error('call attempt not found');
  return {
    attemptId: row.attempt_id,
    callId: row.call_id,
    workspaceId: row.workspace_id,
    name: row.name,
    phoneNumber: row.phone_number,
    preferredLanguage: row.preferred_language,
    defaultLanguage: row.default_language,
    maxCallDurationSeconds: Number(row.max_call_duration_seconds),
  };
}

async function sessionFor(attemptId: string, callSid: string): Promise<VoiceSession> {
  const existing = sessions.get(attemptId);
  if (existing) return existing;
  const session: VoiceSession = {
    ...(await callContext(attemptId)),
    callSid,
    startedAt: Date.now(),
    turnNumber: 0,
    history: [],
  };
  sessions.set(attemptId, session);
  return session;
}

async function downloadRecording(url: string): Promise<Uint8Array> {
  const { accountSid, authToken } = requireTwilioConfig();
  const parsed = new URL(url);
  if (!parsed.hostname.endsWith('twilio.com')) throw new Error('unexpected recording host');
  const response = await twilioRequest(
    `${url.replace(/\/$/, '')}.wav`,
    basicAuth(accountSid, authToken),
  );
  if (!response.ok) throw new Error(`recording download failed with HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

function storeAudio(audio: Buffer, contentType: string): string {
  const token = randomBytes(24).toString('base64url');
  audioFiles.set(token, { audio, contentType, expiresAt: Date.now() + 5 * 60_000 });
  return token;
}

function audioXml(session: VoiceSession, token: string): string {
  const elapsedSeconds = Math.floor((Date.now() - session.startedAt) / 1000);
  const remainingSeconds = session.maxCallDurationSeconds - elapsedSeconds;
  if (remainingSeconds <= 0) return hangupXml();
  const audioUrl = publicUrl(`/v1/twilio/voice/audio/${token}`);
  const action = publicUrl(
    `/v1/twilio/voice/recording?attemptId=${encodeURIComponent(session.attemptId)}`,
  );
  return twimlResponse(
    `<Play>${xmlEscape(audioUrl)}</Play><Record action="${xmlEscape(action)}" method="POST" maxLength="${Math.min(remainingSeconds, 3600)}" timeout="3" playBeep="false"/>`,
  );
}

async function addOptOut(session: VoiceSession): Promise<void> {
  const phone = normalizePhone(session.phoneNumber);
  await transaction(async (client) => {
    await client.query('SELECT id FROM workspaces WHERE id=$1 FOR UPDATE', [session.workspaceId]);
    await client.query(
      `INSERT INTO dnc_entries(workspace_id,normalized_phone_number) VALUES($1,$2) ON CONFLICT DO NOTHING`,
      [session.workspaceId, phone],
    );
  });
}

async function processTurn(session: VoiceSession, audio?: Uint8Array): Promise<string | undefined> {
  session.turnNumber += 1;
  const result = await runVoiceTurn({
    name: session.name,
    preferredLanguage: session.preferredLanguage,
    defaultLanguage: session.defaultLanguage,
    audio,
    mode: 'groq',
    turnId: `twilio-${session.attemptId}-${session.turnNumber}`,
    conversationContext: session.history.slice(-6).join('\n'),
  });
  if (result.intent === 'opt_out') await addOptOut(session);
  if (result.provider !== 'groq-cloud') return undefined;
  const audioEvent = result.events.find((event) => event.type === 'tts_chunk' && event.audioBase64);
  if (!audioEvent?.audioBase64) return undefined;
  session.history.push(
    `Caller: ${result.transcript ?? '(no transcript)'}`,
    `Agent: ${result.responseText}`,
  );
  return storeAudio(Buffer.from(audioEvent.audioBase64, 'base64'), 'audio/wav');
}

export function twilioVoiceRouter() {
  const router = express.Router();
  router.use(express.urlencoded({ extended: false, limit: '64kb' }));

  router.post('/voice/answer', async (req, res) => {
    try {
      validateWebhook(req);
      const attemptId = typeof req.query.attemptId === 'string' ? req.query.attemptId : '';
      if (!attemptId) throw new Error('attemptId is required');
      const session = await sessionFor(attemptId, String(req.body.CallSid ?? ''));
      const token = await processTurn(session);
      res.type('text/xml').send(token ? audioXml(session, token) : hangupXml());
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'twilio_answer_error',
          message: error instanceof Error ? error.message : 'unknown',
        }),
      );
      res.type('text/xml').send(hangupXml());
    }
  });

  router.post('/voice/recording', async (req, res) => {
    try {
      validateWebhook(req);
      const attemptId = typeof req.query.attemptId === 'string' ? req.query.attemptId : '';
      const session = await sessionFor(attemptId, String(req.body.CallSid ?? ''));
      if (req.body.RecordingStatus !== 'completed' || typeof req.body.RecordingUrl !== 'string') {
        res.type('text/xml').send(hangupXml());
        return;
      }
      const audio = await downloadRecording(req.body.RecordingUrl);
      const token = await processTurn(session, audio);
      res.type('text/xml').send(token ? audioXml(session, token) : hangupXml());
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'twilio_recording_error',
          message: error instanceof Error ? error.message : 'unknown',
        }),
      );
      res.type('text/xml').send(hangupXml());
    }
  });

  router.post('/voice/status', (req, res) => {
    try {
      validateWebhook(req);
    } catch {
      res.sendStatus(401);
      return;
    }
    if (typeof req.query.attemptId === 'string') sessions.delete(req.query.attemptId);
    res.sendStatus(204);
  });

  router.get('/voice/audio/:token', (req, res) => {
    const stored = audioFiles.get(req.params.token);
    if (!stored || stored.expiresAt < Date.now()) {
      audioFiles.delete(req.params.token);
      res.sendStatus(404);
      return;
    }
    res.type(stored.contentType).send(stored.audio);
  });
  return router;
}
