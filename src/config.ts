import 'dotenv/config';
import { z } from 'zod';

const booleanEnv = z.preprocess(
  (value) => (typeof value === 'string' ? value.toLowerCase() === 'true' : value),
  z.boolean(),
);

const optionalNonEmptyString = z.preprocess(
  (value) => (value === '' ? undefined : value),
  z.string().min(1).optional(),
);

const optionalUrl = z.preprocess(
  (value) => (value === '' ? undefined : value),
  z.string().url().optional(),
);

const schema = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1).default('postgres://postgres:postgres@localhost:15432/dialler'),
  LOG_LEVEL: z.string().default('info'),
  MAX_IMPORT_BYTES: z.coerce.number().int().positive().default(1_048_576),
  MAX_IMPORT_ROWS: z.coerce.number().int().positive().default(10_000),
  DEVELOPMENT_WALLET_CREDIT: booleanEnv.default(true),
  WORKER_ENABLED: booleanEnv.default(true),
  WORKER_POLL_MS: z.coerce.number().int().positive().default(250),
  LEASE_SECONDS: z.coerce.number().int().positive().default(90),
  RETRY_BASE_SECONDS: z.coerce.number().int().positive().default(5),
  RETRY_MAX_SECONDS: z.coerce.number().int().positive().default(60),
  FAKE_DIAL_LATENCY_MS: z.coerce.number().int().nonnegative().default(100),
  FAKE_DIAL_DURATION_SECONDS: z.coerce.number().int().positive().default(4),
  FAKE_DIAL_SEED: z.string().default('demo'),
  FAKE_DIAL_SCENARIOS: z.string().default(''),
  DIALER_PROVIDER: z.enum(['fake', 'twilio']).default('fake'),
  TWILIO_ACCOUNT_SID: optionalNonEmptyString,
  TWILIO_AUTH_TOKEN: optionalNonEmptyString,
  TWILIO_FROM_NUMBER: optionalNonEmptyString,
  TWILIO_WEBHOOK_BASE_URL: optionalUrl,
  TWILIO_VALIDATE_WEBHOOKS: booleanEnv.default(true),
  VOICE_MODE: z.enum(['mock', 'groq', 'local']).default('mock'),
  GROQ_API_KEY: optionalNonEmptyString,
  GROQ_BASE_URL: z.string().url().default('https://api.groq.com/openai/v1'),
  GROQ_MODEL: z.string().min(1).default('openai/gpt-oss-20b'),
  GROQ_STT_MODEL: z.string().min(1).default('whisper-large-v3-turbo'),
  GROQ_TTS_MODEL: z.string().min(1).default('canopylabs/orpheus-v1-english'),
  GROQ_TTS_VOICE: z.string().min(1).default('troy'),
  LOCAL_VOICE_SERVICE_URL: z.string().url().default('http://127.0.0.1:8765'),
  VOICE_TIMEOUT_MS: z.coerce.number().int().positive().default(8_000),
});

const parsed = schema.parse(process.env);
const testDatabaseUrl =
  process.env.NODE_ENV === 'test' && process.env.TEST_DATABASE_URL
    ? process.env.TEST_DATABASE_URL
    : undefined;

export const config = { ...parsed, DATABASE_URL: testDatabaseUrl ?? parsed.DATABASE_URL };
