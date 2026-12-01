#!/usr/bin/env node
/**
 * GigCater staging integration smoke test.
 *
 * Runs against a REAL staging backend + Supabase project and reports PASS only
 * for checks that actually connected and asserted. Anything that cannot run is
 * reported as SKIP with the missing configuration name — never as PASS.
 *
 * Usage (Node 18+):
 *   cd backend
 *   node scripts/staging-smoke.mjs
 *
 * Reads configuration from backend/.env.staging (git-ignored), or from the file
 * named by SMOKE_ENV_FILE, or from the process environment. It never prints
 * secrets, tokens, signed URLs or key values.
 *
 * Required configuration:
 *   STAGING_API_BASE                e.g. http://localhost:5000/api
 *   SUPABASE_URL                    staging project URL
 *   SUPABASE_ANON_KEY               staging anon key
 *   SUPABASE_SERVICE_ROLE_KEY       staging service-role key (used ONLY to create
 *                                   and delete throwaway test identities)
 *
 * Optional:
 *   STAGING_ADMIN_APP_TOKEN         an existing staging ADMIN app JWT (Admin checks)
 *   STAGING_ADMIN_USER_ID           that Admin's public user id
 *   STAGING_WORKER_ACCESS_TOKEN     use a real Google-session Supabase token
 *   STAGING_AGENT_ACCESS_TOKEN      instead of creating password test users
 *   STAGING_AGENT2_ACCESS_TOKEN
 *   STAGING_WORKER2_ACCESS_TOKEN
 *
 * Google OAuth itself is browser-only: sign in with Google once and export the
 * Supabase access token to exercise the same verified backend exchange with a
 * genuine Google-issued session.
 *
 * Prerequisites and identity model:
 *   1. A running STAGING backend pointed at a STAGING database and a STAGING
 *      Supabase project. Never point STAGING_API_BASE or SUPABASE_URL at
 *      production.
 *   2. Isolated identities: unless a *_ACCESS_TOKEN is supplied, the script uses
 *      the staging service-role key to create <run>-worker@example.com,
 *      <run>-agent@example.com, <run>-agent2@example.com and
 *      <run>-worker2@example.com, confirmed with a random password, and obtains
 *      their Supabase sessions through the password grant. Google OAuth tokens
 *      are browser-only, so export a real token into STAGING_*_ACCESS_TOKEN when
 *      a genuine Google session must be covered.
 *   3. The Admin checks are optional: sign in to staging as the existing Admin
 *      once, then set STAGING_ADMIN_APP_TOKEN (the GigCater app JWT) and
 *      STAGING_ADMIN_USER_ID. No Admin account is created by this script.
 *   4. Cleanup deletes ONLY the Supabase identities this run created, and only
 *      after re-checking that each email starts with the run id. GigCater rows
 *      (users, events, applications) are never deleted automatically; the
 *      printed SQL is staging-only and must be reviewed before running.
 */
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: process.env.SMOKE_ENV_FILE || path.join(HERE, '..', '.env.staging') });

const API = (process.env.STAGING_API_BASE || '').replace(/\/+$/, '');
const SB_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SB_ANON = process.env.SUPABASE_ANON_KEY || '';
const SB_SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const ADMIN_TOKEN = process.env.STAGING_ADMIN_APP_TOKEN || '';
const ADMIN_ID = process.env.STAGING_ADMIN_USER_ID || '';

const RUN = `staging-smoke-${Date.now()}`;
const PASSWORD = `Aa1!${crypto.randomUUID()}`;
const results = [];

// ---------- reporting ----------
function record(state, name, detail) {
  results.push({ state, name, detail });
  const label = state.padEnd(4);
  console.log(`[${label}] ${name}${detail ? ` — ${detail}` : ''}`);
}
async function step(name, fn) {
  try {
    const detail = await fn();
    record('PASS', name, detail || '');
  } catch (error) {
    record('FAIL', name, error?.message || String(error));
  }
}
function skip(name, reason) {
  record('SKIP', name, reason);
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

// ---------- http helpers ----------
async function request(url, { method = 'GET', token, body, headers = {}, raw } = {}) {
  const init = { method, headers: { ...headers } };
  if (token) init.headers.Authorization = `Bearer ${token}`;
  if (raw !== undefined) {
    init.body = raw;
  } else if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON body */
  }
  return { status: res.status, ok: res.ok, json, text };
}

const api = (p, opts = {}) => request(`${API}${p}`, opts);

async function upload(token, fileType, fileName, buffer, contentType) {
  return api(
    `/upload/file?fileType=${encodeURIComponent(fileType)}&fileName=${encodeURIComponent(fileName)}`,
    { method: 'POST', token, raw: buffer, headers: { 'Content-Type': contentType } }
  );
}

// ---------- Supabase helpers ----------
async function sbAdmin(pathname, init = {}) {
  return request(`${SB_URL}/auth/v1/admin${pathname}`, {
    ...init,
    headers: {
      apikey: SB_SERVICE,
      Authorization: `Bearer ${SB_SERVICE}`,
      ...(init.headers || {}),
    },
  });
}

async function createTestIdentity(label) {
  const email = `${RUN}-${label}@example.com`;
  const created = await sbAdmin('/users', {
    method: 'POST',
    body: { email, password: PASSWORD, email_confirm: true },
  });
  assert(created.status < 300, `Could not create Supabase test user (${created.status})`);

  const signIn = await request(`${SB_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: SB_ANON },
    body: { email, password: PASSWORD },
  });
  assert(signIn.ok && signIn.json?.access_token, `Test identity sign-in failed (${signIn.status})`);
  return { email, id: created.json?.id, accessToken: signIn.json.access_token };
}

async function deleteTestIdentities(identities) {
  let deleted = 0;
  for (const { id, email } of identities) {
    // Never delete anything that is not obviously this run's throwaway identity.
    if (!id || !email || !email.startsWith(`${RUN}-`) || !email.endsWith('@example.com')) continue;
    await sbAdmin(`/users/${id}`, { method: 'DELETE' });
    deleted += 1;
  }
  return deleted;
}

// ---------- fixtures ----------
// 1x1 transparent PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
// Minimal PDF, enough to exercise the idProof MIME path.
const PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n'
);

// ---------- test run ----------
async function main() {
  const missing = [];
  if (!API) missing.push('STAGING_API_BASE');
  if (!SB_URL) missing.push('SUPABASE_URL');
  if (!SB_ANON) missing.push('SUPABASE_ANON_KEY');
  if (missing.length) {
    console.error('Missing configuration for the staging smoke test:');
    for (const name of missing) console.error(`  - ${name}`);
    console.error('\nCopy backend/.env.staging.example to backend/.env.staging and fill it in.');
    console.error('No checks were run, so nothing is reported as passing.');
    process.exit(2);
  }

  console.log(`GigCater staging smoke test ${RUN}`);
  console.log(`Backend: ${API}`);
  let supabaseHost = 'invalid SUPABASE_URL';
  try {
    supabaseHost = new URL(SB_URL).host;
  } catch {
    /* reported by the first Supabase check */
  }
  console.log(`Supabase: ${supabaseHost}\n`);

  await step('backend health endpoint responds', async () => {
    const res = await api('/health');
    assert(res.ok && res.json?.status === 'ok', `Unexpected health response (${res.status})`);
    return 'status=ok';
  });

  // ---- identities ----
  const createdIdentities = [];
  let workerAccess = process.env.STAGING_WORKER_ACCESS_TOKEN || '';
  let agentAccess = process.env.STAGING_AGENT_ACCESS_TOKEN || '';
  let agent2Access = process.env.STAGING_AGENT2_ACCESS_TOKEN || '';
  let worker2Access = process.env.STAGING_WORKER2_ACCESS_TOKEN || '';

  if (!workerAccess || !agentAccess || !agent2Access || !worker2Access) {
    if (!SB_SERVICE) {
      skip('create throwaway test identities', 'SUPABASE_SERVICE_ROLE_KEY not set');
    } else {
      await step('create throwaway Supabase test identities', async () => {
        const create = async (label) => {
          const identity = await createTestIdentity(label);
          createdIdentities.push({ id: identity.id, email: identity.email });
          return identity.accessToken;
        };

        if (!workerAccess) workerAccess = await create('worker');
        if (!agentAccess) agentAccess = await create('agent');
        if (!agent2Access) agent2Access = await create('agent2');
        if (!worker2Access) worker2Access = await create('worker2');

        return `${createdIdentities.length} identities`;
      });
    }
  }

  if (!workerAccess || !agentAccess) {
    console.error('\nNo Worker/Agent Supabase sessions are available, so the rest of the suite cannot run.');
    summarize();
    await deleteTestIdentities(createdIdentities);
    process.exit(2);
  }

  // ---- auth ----
  let workerToken = '';
  let workerId = '';
  let agentToken = '';
  let agentId = '';
  let agent2Token = '';

  await step('POST /api/auth/google verifies a real Supabase session', async () => {
    const res = await api('/auth/google', {
      method: 'POST',
      body: { accessToken: workerAccess, requestedRole: 'WORKER' },
    });
    assert(res.ok, `Expected 200, got ${res.status}: ${res.json?.error || ''}`);
    assert(res.json?.token && res.json?.user?.id, 'No app token/user returned');
    workerToken = res.json.token;
    workerId = res.json.user.id;
    return `role=${res.json.user.role}`;
  });

  if (!workerToken) {
    console.error('\nAuthentication failed, so dependent checks cannot run.');
    summarize();
    await deleteTestIdentities(createdIdentities);
    process.exit(1);
  }

  await step('invalid Supabase token is rejected', async () => {
    const res = await api('/auth/google', {
      method: 'POST',
      body: { accessToken: 'not-a-valid-supabase-token', requestedRole: 'WORKER' },
    });
    assert(res.status === 401, `Expected 401, got ${res.status}`);
    return '401';
  });

  await step('GET /api/auth/me returns the verified session', async () => {
    const res = await api('/auth/me', { token: workerToken });
    assert(res.ok, `Expected 200, got ${res.status}`);
    assert(res.json?.user?.id === workerId, 'User id mismatch');
    assert(res.json.user.supabaseUid, 'supabaseUid missing on the stored user');
    return `supabaseUid persisted`;
  });

  await step('Agent session is verified and mapped to AGENT', async () => {
    const res = await api('/auth/google', {
      method: 'POST',
      body: { accessToken: agentAccess, requestedRole: 'AGENT' },
    });
    assert(res.ok, `Expected 200, got ${res.status}`);
    assert(res.json?.user?.role === 'AGENT', `Role is ${res.json?.user?.role}`);
    agentToken = res.json.token;
    agentId = res.json.user.id;
    return `user=${agentId}`;
  });

  await step('Worker cannot create events', async () => {
    const res = await api('/events', {
      method: 'POST',
      token: workerToken,
      body: { title: RUN, location: 'x', date: '2030-01-01', startTime: '10:00', endTime: '12:00', workersNeeded: 1, payPerWorker: 100 },
    });
    assert(res.status === 403, `Expected 403, got ${res.status}`);
    return '403';
  });

  // ---- storage uploads ----
  let photoKey = '';
  let idProofKey = '';
  let checkInKey = '';
  let checkOutKey = '';
  let proofKey = '';

  await step('profile photo upload returns an object key, not a URL', async () => {
    const res = await upload(workerToken, 'profilePhoto', 'smoke.png', PNG, 'image/png');
    assert(res.status === 201, `Expected 201, got ${res.status}: ${res.json?.error || ''}`);
    assert(res.json?.objectKey, 'No objectKey returned');
    assert(!res.json?.fileUrl, 'Response still exposes a URL');
    photoKey = res.json.objectKey;
    return `key pattern=${/^user_[^/]+\/profilePhoto_\d+_/.test(photoKey)}`;
  });

  await step('ID proof upload is accepted (PDF)', async () => {
    const res = await upload(workerToken, 'idProof', 'id.pdf', PDF, 'application/pdf');
    assert(res.status === 201, `Expected 201, got ${res.status}`);
    assert(res.json?.isRestricted === true, 'ID proof not flagged restricted');
    idProofKey = res.json.objectKey;
    return 'restricted';
  });

  await step('unsupported MIME type is rejected', async () => {
    const res = await upload(workerToken, 'profilePhoto', 'x.gif', Buffer.from('GIF89a'), 'image/gif');
    assert(res.status === 415, `Expected 415, got ${res.status}`);
    return '415';
  });

  let agentPhotoKey = '';
  await step('Agent profile photo uploads', async () => {
    const res = await upload(agentToken, 'profilePhoto', 'agent.png', PNG, 'image/png');
    assert(res.status === 201, `Expected 201, got ${res.status}`);
    agentPhotoKey = res.json.objectKey;
    return 'ok';
  });

  // ---- profiles ----
  await step('Worker profile persists with the uploaded keys', async () => {
    const res = await api('/profile', {
      method: 'POST',
      token: workerToken,
      body: { name: RUN, age: 30, contactPhone: '9000000000', profilePhotoKey: photoKey, idProofKey, gpayNumber: 'smoke@upi' },
    });
    assert(res.ok, `Expected 200, got ${res.status}: ${res.json?.error || ''}`);

    const read = await api('/profile', { token: workerToken });
    assert(read.ok && read.json?.profile?.profilePhotoKey === photoKey, 'Worker profile did not persist');
    return 'persisted';
  });

  await step('Agent profile persists', async () => {
    const res = await api('/profile/agent', {
      method: 'POST',
      token: agentToken,
      body: { name: `${RUN} agent`, phone: '9111111111', whatsappNumber: '9111111111', photos: agentPhotoKey },
    });
    assert(res.ok, `Expected 200, got ${res.status}: ${res.json?.error || ''}`);
    const read = await api('/profile/agent', { token: agentToken });
    assert(read.ok && read.json?.profile?.name, 'Agent profile did not persist');
    return 'persisted';
  });

  // ---- signed URLs & authorization ----
  await step('Agent receives a signed URL for the shared profile photo', async () => {
    const res = await api(`/upload/media-url?key=${encodeURIComponent(photoKey)}`, { token: agentToken });
    assert(res.ok, `Expected 200, got ${res.status}: ${res.json?.error || ''}`);
    assert(res.json?.url && res.json?.expiresAt, 'No signed url/expiry returned');
    return 'issued';
  });

  await step('signed URL actually serves the private object', async () => {
    const signed = await api(`/upload/media-url?key=${encodeURIComponent(photoKey)}`, { token: agentToken });
    assert(signed.ok, 'Could not obtain signed URL');
    const file = await fetch(signed.json.url);
    assert(file.ok, `Storage returned ${file.status}`);
    const bytes = Buffer.from(await file.arrayBuffer());
    assert(bytes.length === PNG.length, `Unexpected object size ${bytes.length}`);
    return `${bytes.length} bytes`;
  });

  await step('ID proof signed URL is allowed for its owner', async () => {
    const res = await api(`/upload/media-url?key=${encodeURIComponent(idProofKey)}`, { token: workerToken });
    assert(res.ok, `Expected 200, got ${res.status}`);
    return 'owner allowed';
  });

  await step('ID proof signed URL is denied for another user', async () => {
    const res = await api(`/upload/media-url?key=${encodeURIComponent(idProofKey)}`, { token: agentToken });
    assert(res.status === 403, `Expected 403, got ${res.status}`);
    return '403';
  });

  await step('ID proof byte stream is allowed for its owner', async () => {
    const res = await api(`/profile/id-proof/worker/${workerId}`, { token: workerToken });
    assert(res.ok, `Expected 200, got ${res.status}`);
    return 'owner allowed';
  });

  await step('ID proof byte stream is denied for another user', async () => {
    const res = await api(`/profile/id-proof/worker/${workerId}`, { token: agentToken });
    assert(res.status === 403, `Expected 403, got ${res.status}`);
    return '403';
  });

  await step('malformed object keys are rejected', async () => {
    const res = await api(`/upload/media-url?key=${encodeURIComponent('../../etc/passwd')}`, { token: agentToken });
    assert(res.status === 400, `Expected 400, got ${res.status}`);
    return '400';
  });

  // ---- workflow: event → application → approval → attendance → payment ----
  let eventId = '';
  await step('Agent creates an event', async () => {
    const res = await api('/events', {
      method: 'POST',
      token: agentToken,
      body: {
        title: `${RUN} event`,
        category: 'Banquet Serving',
        description: 'staging smoke test',
        location: 'Staging Hall',
        date: '2030-06-01',
        startTime: '10:00',
        endTime: '18:00',
        workersNeeded: 1,
        payPerWorker: 500,
      },
    });
    assert(res.status === 201, `Expected 201, got ${res.status}: ${res.json?.error || ''}`);
    eventId = res.json.event.id;
    return `event=${eventId}`;
  });

  let applicationId = '';
  await step('Worker applies to the event', async () => {
    const res = await api('/applications/apply', {
      method: 'POST',
      token: workerToken,
      body: { eventId, groupSize: 1 },
    });
    assert(res.status === 201, `Expected 201, got ${res.status}: ${res.json?.error || ''}`);
    applicationId = res.json.application.id;
    assert(res.json.application.status === 'APPLIED', 'Unexpected initial status');
    return `application=${applicationId}`;
  });

  await step('Agent approves the application', async () => {
    const res = await api(`/applications/${applicationId}/status`, {
      method: 'PATCH',
      token: agentToken,
      body: { status: 'APPROVED' },
    });
    assert(res.ok, `Expected 200, got ${res.status}: ${res.json?.error || ''}`);
    return 'APPROVED';
  });

  if (!agent2Access) {
    skip('a different Agent cannot change that application', 'no second Agent session configured');
  } else await step('a different Agent cannot change that application', async () => {
    const second = await api('/auth/google', {
      method: 'POST',
      body: { accessToken: agent2Access, requestedRole: 'AGENT' },
    });
    assert(second.ok, `Second agent sign-in failed (${second.status})`);
    agent2Token = second.json.token;
    const res = await api(`/applications/${applicationId}/status`, {
      method: 'PATCH',
      token: agent2Token,
      body: { status: 'REJECTED' },
    });
    assert(res.status === 403, `Expected 403, got ${res.status}`);
    return '403';
  });

  await step('Worker checks in with an attendance photo', async () => {
    const up = await upload(workerToken, 'checkInPhoto', 'in.png', PNG, 'image/png');
    assert(up.status === 201, `Check-in photo upload failed (${up.status})`);
    checkInKey = up.json.objectKey;
    const res = await api(`/applications/${applicationId}/check-in`, {
      method: 'POST',
      token: workerToken,
      body: { checkInPhoto: checkInKey, latitude: 19.076, longitude: 72.8777 },
    });
    assert(res.ok, `Expected 200, got ${res.status}: ${res.json?.error || ''}`);
    assert(res.json.application.checkInLat, 'Geotag not stored');
    return 'checked in';
  });

  await step('owning Agent can read the check-in photo via a signed URL', async () => {
    const res = await api(`/upload/media-url?key=${encodeURIComponent(checkInKey)}`, { token: agentToken });
    assert(res.ok, `Expected 200, got ${res.status}`);
    return 'issued';
  });

  if (!agent2Access) {
    skip('another Agent cannot read that check-in photo', 'no second Agent session configured');
  } else await step('another Agent cannot read that check-in photo', async () => {
    const second = await api('/auth/google', {
      method: 'POST',
      body: { accessToken: agent2Access, requestedRole: 'AGENT' },
    });
    assert(second.ok, `Second agent sign-in failed (${second.status})`);
    const res = await api(`/upload/media-url?key=${encodeURIComponent(checkInKey)}`, {
      token: second.json.token,
    });
    assert(res.status === 403, `Expected 403, got ${res.status}`);
    return '403';
  });

  if (!worker2Access) {
    skip('another Worker cannot read that check-in photo', 'no second Worker session configured');
  } else await step('another Worker cannot read that check-in photo', async () => {
    const second = await api('/auth/google', {
      method: 'POST',
      body: { accessToken: worker2Access, requestedRole: 'WORKER' },
    });
    assert(second.ok, `Second worker sign-in failed (${second.status})`);
    const res = await api(`/upload/media-url?key=${encodeURIComponent(checkInKey)}`, {
      token: second.json.token,
    });
    assert(res.status === 403, `Expected 403, got ${res.status}`);
    return '403';
  });

  await step('Worker checks out, starting the payment clock', async () => {
    const up = await upload(workerToken, 'checkOutPhoto', 'out.png', PNG, 'image/png');
    assert(up.status === 201, `Check-out photo upload failed (${up.status})`);
    checkOutKey = up.json.objectKey;
    const res = await api(`/applications/${applicationId}/check-out`, {
      method: 'POST',
      token: workerToken,
      body: { checkOutPhoto: checkOutKey, latitude: 19.076, longitude: 72.8777 },
    });
    assert(res.ok, `Expected 200, got ${res.status}: ${res.json?.error || ''}`);
    assert(res.json.application.paymentStatus === 'PENDING', 'Payment clock did not start');
    return 'PENDING';
  });

  await step('Agent completes the application with a rating', async () => {
    const res = await api(`/applications/${applicationId}/status`, {
      method: 'PATCH',
      token: agentToken,
      body: { status: 'COMPLETED', rating: 5, attendanceConfirmed: true },
    });
    assert(res.ok, `Expected 200, got ${res.status}: ${res.json?.error || ''}`);
    return 'COMPLETED';
  });

  await step('Agent marks the payment paid with proof', async () => {
    const up = await upload(agentToken, 'paymentProof', 'proof.png', PNG, 'image/png');
    assert(up.status === 201, `Payment proof upload failed (${up.status})`);
    proofKey = up.json.objectKey;
    const res = await api(`/applications/${applicationId}/mark-paid`, {
      method: 'PATCH',
      token: agentToken,
      body: { paymentReference: 'SMOKE-UTR', paymentProofKey: proofKey },
    });
    assert(res.ok, `Expected 200, got ${res.status}: ${res.json?.error || ''}`);
    return 'paid';
  });

  await step('owning Worker can read the payment proof', async () => {
    const res = await api(`/upload/media-url?key=${encodeURIComponent(proofKey)}`, { token: workerToken });
    assert(res.ok, `Expected 200, got ${res.status}`);
    return 'worker allowed';
  });

  await step('owning Agent can read the payment proof', async () => {
    const res = await api(`/upload/media-url?key=${encodeURIComponent(proofKey)}`, { token: agentToken });
    assert(res.ok, `Expected 200, got ${res.status}`);
    return 'agent allowed';
  });

  if (!agent2Access) {
    skip('another Agent cannot read the payment proof', 'no second Agent session configured');
  } else await step('another Agent cannot read the payment proof', async () => {
    const second = await api('/auth/google', {
      method: 'POST',
      body: { accessToken: agent2Access, requestedRole: 'AGENT' },
    });
    assert(second.ok, `Second agent sign-in failed (${second.status})`);
    const res = await api(`/upload/media-url?key=${encodeURIComponent(proofKey)}`, {
      token: second.json.token,
    });
    assert(res.status === 403, `Expected 403, got ${res.status}`);
    return '403';
  });

  if (!worker2Access) {
    skip('another Worker cannot read the payment proof', 'no second Worker session configured');
  } else await step('another Worker cannot read the payment proof', async () => {
    const second = await api('/auth/google', {
      method: 'POST',
      body: { accessToken: worker2Access, requestedRole: 'WORKER' },
    });
    assert(second.ok, `Second worker sign-in failed (${second.status})`);
    const res = await api(`/upload/media-url?key=${encodeURIComponent(proofKey)}`, {
      token: second.json.token,
    });
    assert(res.status === 403, `Expected 403, got ${res.status}`);
    return '403';
  });

  await step('Worker confirms payment received', async () => {
    const res = await api(`/applications/${applicationId}/payment-confirm`, {
      method: 'PATCH',
      token: workerToken,
      body: {},
    });
    assert(res.ok, `Expected 200, got ${res.status}: ${res.json?.error || ''}`);
    assert(res.json.application.status === 'PAID', 'Application not PAID');
    return 'PAID';
  });

  // ---- role switching ----
  await step('role switching keeps the same account and is persisted', async () => {
    const toAgent = await api('/auth/switch-role', { method: 'POST', token: workerToken, body: { role: 'AGENT' } });
    assert(toAgent.ok, `Switch to AGENT failed (${toAgent.status})`);
    assert(toAgent.json.user.id === workerId, 'Account id changed on switch');
    assert(toAgent.json.user.role === 'AGENT', 'Role not switched');

    const back = await api('/auth/switch-role', {
      method: 'POST',
      token: toAgent.json.token,
      body: { role: 'WORKER' },
    });
    assert(back.ok, `Switch back failed (${back.status})`);
    assert(back.json.user.id === workerId && back.json.user.role === 'WORKER', 'Switch back failed');
    return 'same account, role persisted';
  });

  // ---- Admin-only checks ----
  if (!ADMIN_TOKEN || !ADMIN_ID) {
    skip('Admin can read another user’s ID proof', 'STAGING_ADMIN_APP_TOKEN / STAGING_ADMIN_USER_ID not set');
    skip('Admin can read the payment proof', 'STAGING_ADMIN_APP_TOKEN not set');
    skip('single private bucket is reachable (diagnostics)', 'STAGING_ADMIN_APP_TOKEN not set');
  } else {
    await step('Admin can read another user’s ID proof', async () => {
      const res = await api(`/upload/media-url?key=${encodeURIComponent(idProofKey)}`, { token: ADMIN_TOKEN });
      assert(res.ok, `Expected 200, got ${res.status}`);
      return 'admin allowed';
    });

    await step('Admin can read the payment proof', async () => {
      const res = await api(`/upload/media-url?key=${encodeURIComponent(proofKey)}`, { token: ADMIN_TOKEN });
      assert(res.ok, `Expected 200, got ${res.status}`);
      return 'admin allowed';
    });

    await step('single private bucket is reachable (diagnostics)', async () => {
      const res = await api('/upload/diagnostics', { token: ADMIN_TOKEN });
      assert(res.ok, `Expected 200, got ${res.status}`);
      assert(res.json?.bucket?.reachable === true, 'Bucket not reachable');
      assert(res.json?.bucket?.bucket === 'gigcater-private', `Bucket is ${res.json?.bucket?.bucket}`);
      return 'gigcater-private reachable';
    });
  }

  // ---- cleanup ----
  if (eventId) {
    await step('cancelling the test event', async () => {
      const res = await api(`/events/${eventId}/status`, {
        method: 'PATCH',
        token: agentToken,
        body: { status: 'CANCELLED' },
      });
      assert(res.ok, `Expected 200, got ${res.status}`);
      return 'CANCELLED';
    });
  }

  if (createdIdentities.length) {
    await step('deleting throwaway Supabase identities', async () => {
      const deleted = await deleteTestIdentities(createdIdentities);
      return `${deleted} of ${createdIdentities.length} deleted`;
    });
  }

  summarize();

  if (!results.some((r) => r.state === 'FAIL')) {
    console.log('\nStaging row cleanup (optional, run on the STAGING database only — never production).');
    console.log('No GigCater rows were deleted by this run; review these before running them:');
    console.log(`  DELETE FROM "events" WHERE title LIKE '${RUN}%';`);
    console.log(`  DELETE FROM "users" WHERE "authEmail" LIKE '${RUN}%';`);
  }
}

function summarize() {
  const count = (s) => results.filter((r) => r.state === s).length;
  console.log('\n──────── summary ────────');
  console.log(`PASS ${count('PASS')}   FAIL ${count('FAIL')}   SKIP ${count('SKIP')}`);
  if (count('SKIP')) {
    console.log('\nSkipped (not verified, not passing):');
    for (const r of results.filter((x) => x.state === 'SKIP')) console.log(`  - ${r.name}: ${r.detail}`);
  }
  if (count('FAIL')) {
    console.log('\nFailed:');
    for (const r of results.filter((x) => x.state === 'FAIL')) console.log(`  - ${r.name}: ${r.detail}`);
  }
}

main()
  .then(() => {
    process.exitCode = results.some((r) => r.state === 'FAIL') ? 1 : 0;
  })
  .catch(async (error) => {
    console.error('\nSmoke test crashed:', error?.message || error);
    process.exitCode = 1;
  });
