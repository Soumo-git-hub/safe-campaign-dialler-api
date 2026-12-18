import { randomUUID } from 'node:crypto';

const baseUrl = process.env.DEMO_BASE_URL ?? 'http://localhost:3000';
const workspaceId = process.env.DEMO_WORKSPACE_ID ?? '00000000-0000-0000-0000-000000000001';
const runId = randomUUID().slice(0, 8);
const phoneSuffix = Number(Date.now().toString().slice(-6));
const normalPhone = `+919000${phoneSuffix.toString().padStart(6, '0')}`;
const dncPhone = `+919000${((phoneSuffix + 1) % 1_000_000).toString().padStart(6, '0')}`;
const busyPhone = '+919000000004';
const permanentPhone = '+919000000003';
const baseHeaders = { 'X-Workspace-Id': workspaceId };

type ApiEnvelope<T> = { data: T };
type Lead = { id: string; phoneNumber: string };
type Call = {
  id: string;
  leadId: string;
  status: string;
  attemptNumber: number;
  chargedSeconds: number;
  failureCode: string | null;
};

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { ...baseHeaders, ...(init.headers ?? {}) },
  });
  const body = (await response.json()) as ApiEnvelope<T> | { error?: { message?: string } };
  if (!response.ok)
    throw new Error(
      `${init.method ?? 'GET'} ${path} -> ${response.status}: ${JSON.stringify(body)}`,
    );
  return (body as ApiEnvelope<T>).data;
}

function jsonHeaders(idempotencyKey: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'Idempotency-Key': idempotencyKey,
  };
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

const csv = [
  'name,phoneNumber,preferredLanguage',
  `Normal demo ${runId},${normalPhone},en-IN`,
  `Busy demo ${runId},${busyPhone},en-IN`,
  `Permanent demo ${runId},${permanentPhone},en-IN`,
  `DNC demo ${runId},${dncPhone},hi-IN`,
].join('\n');

const form = new FormData();
form.append('file', new Blob([csv], { type: 'text/csv' }), `rana-demo-${runId}.csv`);
const imported = await request<{
  totalRows: number;
  imported: number;
  duplicates: number;
  invalid: number;
}>('/v1/leads/import', {
  method: 'POST',
  headers: { 'Idempotency-Key': `demo-import-${runId}` },
  body: form,
});

await request('/v1/dnc', {
  method: 'POST',
  headers: jsonHeaders(`demo-dnc-${runId}`),
  body: JSON.stringify({ phoneNumber: dncPhone }),
});

const walletBefore = await request<{
  balanceSeconds: number;
  reservedSeconds: number;
  availableSeconds: number;
}>('/v1/wallet');

const walletCredit = await request<{
  balanceSeconds: number;
  reservedSeconds: number;
  availableSeconds: number;
}>('/v1/wallet/credit', {
  method: 'POST',
  headers: jsonHeaders(`demo-credit-${runId}`),
  body: JSON.stringify({ seconds: 60, reason: `RANA demo ${runId}` }),
});

const leads = await request<{ items: Lead[] }>('/v1/leads?limit=100');
const leadByPhone = new Map(leads.items.map((lead) => [lead.phoneNumber, lead]));
const selectedLeads = [normalPhone, busyPhone, permanentPhone, dncPhone].map((phone) => {
  const lead = leadByPhone.get(phone);
  if (!lead) throw new Error(`Demo lead was not returned by the API: ${phone}`);
  return lead;
});

const campaign = await request<{ id: string; status: string }>('/v1/campaigns', {
  method: 'POST',
  headers: jsonHeaders(`demo-campaign-${runId}`),
  body: JSON.stringify({
    name: `RANA safe dialler demo ${runId}`,
    defaultLanguage: 'en-IN',
    maxCallDurationSeconds: 10,
    maxAttempts: 3,
    leadIds: selectedLeads.map((lead) => lead.id),
  }),
});

await request(`/v1/campaigns/${campaign.id}/start`, {
  method: 'POST',
  headers: jsonHeaders(`demo-start-${runId}`),
  body: '{}',
});

let calls: Call[] = [];
for (let attempt = 0; attempt < 60; attempt++) {
  const result = await request<{ items: Call[] }>(`/v1/campaigns/${campaign.id}/calls?limit=100`);
  calls = result.items;
  if (
    calls.length === selectedLeads.length &&
    calls.every((call) => ['COMPLETED', 'FAILED_FINAL', 'SKIPPED_DNC'].includes(call.status))
  )
    break;
  await sleep(500);
}

const callByLeadId = new Map(calls.map((call) => [call.leadId, call]));
const scenarioResult = (phone: string): Call => {
  const lead = leadByPhone.get(phone);
  const call = lead ? callByLeadId.get(lead.id) : undefined;
  if (!call) throw new Error(`No final call state returned for demo number ${phone}`);
  return call;
};
const normal = scenarioResult(normalPhone);
const busy = scenarioResult(busyPhone);
const permanent = scenarioResult(permanentPhone);
const dnc = scenarioResult(dncPhone);
const walletAfter = await request<{
  balanceSeconds: number;
  reservedSeconds: number;
  availableSeconds: number;
}>('/v1/wallet');

if (normal.status !== 'COMPLETED')
  throw new Error(`Normal scenario did not complete: ${normal.status}`);
if (busy.status !== 'COMPLETED' || busy.attemptNumber !== 2)
  throw new Error(`Busy retry scenario was not exercised: ${busy.status}/${busy.attemptNumber}`);
if (permanent.status !== 'FAILED_FINAL' || permanent.attemptNumber !== 1)
  throw new Error(
    `Permanent-failure scenario was not exercised: ${permanent.status}/${permanent.attemptNumber}`,
  );
if (dnc.status !== 'SKIPPED_DNC' || dnc.attemptNumber !== 0)
  throw new Error(`DNC scenario was not exercised: ${dnc.status}/${dnc.attemptNumber}`);

console.log(`Demo run ${runId} complete`);
console.log(
  `Import: ${imported.imported} imported, ${imported.duplicates} duplicates, ${imported.invalid} invalid`,
);
console.log(`Campaign: ${campaign.id}`);
console.log(
  `Calls: answered=${normal.status}, busy->answered=${busy.status} (attempt ${busy.attemptNumber}), permanent=${permanent.status}, dnc=${dnc.status}`,
);
console.log(
  `Wallet: before ${walletBefore.availableSeconds}s available, credited ${walletCredit.balanceSeconds}s balance, after ${walletAfter.availableSeconds}s available / ${walletAfter.reservedSeconds}s reserved`,
);
