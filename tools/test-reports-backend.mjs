#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const backendDir = resolve(import.meta.dirname, '../exact/reports-backend');
const bin = join(backendDir, 'node_modules/.bin/snapback6');
const dir = mkdtempSync(join(tmpdir(), 'lexy-reports-test-'));
const port = 18080 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;

const child = spawn(bin, ['dev', '--schema', join(backendDir, 'schema.ts'), '--dir', dir, '--port', String(port)], {
  stdio: ['ignore', 'pipe', 'pipe'],
});
let stderr = '';
child.stderr.on('data', d => { stderr += d.toString(); });

async function waitReady() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${base}/healthz`);
      if (r.ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`snapback6 dev did not start: ${stderr}`);
}

async function postJson(path, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: r.status, json };
}

async function getJson(path, token) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const r = await fetch(`${base}${path}`, { headers });
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: r.status, json };
}

try {
  await waitReady();

  // 1. Admin signs up and claims the singleton seat
  const adminSignup = await postJson('/auth/signup', { email: 'admin@lexy.test', password: 'super-strong-password-123' });
  assert.equal(adminSignup.status, 200, `admin signup failed: ${JSON.stringify(adminSignup)}`);
  const adminToken = adminSignup.json.bearer_token ?? adminSignup.json.token ?? adminSignup.json.session?.token;
  assert.ok(adminToken, `missing admin token in ${JSON.stringify(adminSignup.json)}`);

  // 2. Guest cannot claim admin
  const guest1 = await postJson('/auth/guest', {});
  assert.equal(guest1.status, 200, `guest1 auth failed: ${JSON.stringify(guest1)}`);
  const guest1Token = guest1.json.bearer_token ?? guest1.json.token ?? guest1.json.session?.token;
  assert.ok(guest1Token, `missing guest1 token in ${JSON.stringify(guest1.json)}`);

  const badClaim = await postJson('/v1/op/claimAdmin', { idempotencyKey: 'claim-guest' }, guest1Token);
  assert.equal(badClaim.json.accepted, false, `guest should not claim admin: ${JSON.stringify(badClaim)}`);
  assert.equal(badClaim.json.code, 'FORBIDDEN');

  // 3. Admin claims admin seat once; second claim fails
  const claim1 = await postJson('/v1/op/claimAdmin', { idempotencyKey: 'claim-1' }, adminToken);
  assert.equal(claim1.status, 200, `admin claim failed: ${JSON.stringify(claim1)}`);
  assert.equal(claim1.json.accepted, true);

  const otherUser = await postJson('/auth/signup', { email: 'attacker@lexy.test', password: 'other-password-1234' });
  const otherToken = otherUser.json.bearer_token ?? otherUser.json.token ?? otherUser.json.session?.token;
  const claim2 = await postJson('/v1/op/claimAdmin', { idempotencyKey: 'claim-2' }, otherToken);
  assert.equal(claim2.json.accepted ?? false, false, `second claim must fail: ${JSON.stringify(claim2)}`);

  // 4. Guest 1 submits an auto report and a user report
  const r1 = await postJson('/v1/op/submitReport', {
    idempotencyKey: 'rep-1',
    id: 'rep-1',
    device_id: 'dev-aaaa-1111',
    trigger: 'auto',
    category: 'decode-error',
    fingerprint: 'status:missing-fugage:bZ4X:24MM',
    user_note: null,
    user_car: '2025 Toyota bZ4X',
    vehicle_summary: 'T 2025 bZ4X 24MM E',
    app_version: '1.0.1 (95)',
    error_summary: 'Incomplete status snapshot: missing fugage',
    meta_json: JSON.stringify({ brand: 'T', ev: true }),
    trace_json: JSON.stringify([{ endpoint: '/v1/remote/route/status', status: 200 }]),
    snapshots_json: JSON.stringify({ status: { telemetry: { odo: { value: 1200 } } } }),
  }, guest1Token);
  assert.equal(r1.status, 200, `submitReport r1 failed: ${JSON.stringify(r1)}`);
  assert.equal(r1.json.accepted, true);

  // Idempotent retry with same idempotencyKey succeeds cleanly without duplicate
  const r1Retry = await postJson('/v1/op/submitReport', {
    idempotencyKey: 'rep-1',
    id: 'rep-1',
    device_id: 'dev-aaaa-1111',
    trigger: 'auto',
    category: 'decode-error',
    fingerprint: 'status:missing-fugage:bZ4X:24MM',
    user_note: null,
    user_car: '2025 Toyota bZ4X',
    vehicle_summary: 'T 2025 bZ4X 24MM E',
    app_version: '1.0.1 (95)',
    error_summary: 'Incomplete status snapshot: missing fugage',
    meta_json: JSON.stringify({ brand: 'T', ev: true }),
    trace_json: JSON.stringify([{ endpoint: '/v1/remote/route/status', status: 200 }]),
    snapshots_json: JSON.stringify({ status: { telemetry: { odo: { value: 1200 } } } }),
  }, guest1Token);
  assert.equal(r1Retry.status, 200, `idempotent retry failed: ${JSON.stringify(r1Retry)}`);

  // 5. Guest 2 submits a manual feedback report
  const guest2 = await postJson('/auth/guest', {});
  const guest2Token = guest2.json.bearer_token ?? guest2.json.token ?? guest2.json.session?.token;
  const r2 = await postJson('/v1/op/submitReport', {
    idempotencyKey: 'rep-2',
    id: 'rep-2',
    device_id: 'dev-bbbb-2222',
    trigger: 'user',
    category: 'car-data',
    fingerprint: 'user:car-data:rav4',
    user_note: 'My RAV4 Prime battery range is not showing up',
    user_car: '2024 Toyota RAV4 Prime XSE',
    vehicle_summary: 'T 2024 RAV4 21MM P',
    app_version: '1.0.1 (95)',
    error_summary: '',
    meta_json: '{}',
    trace_json: '[]',
    snapshots_json: '{}',
  }, guest2Token);
  assert.equal(r2.status, 200, `submitReport r2 failed: ${JSON.stringify(r2)}`);
  assert.equal(r2.json.accepted, true);

  // 6. Privacy isolation: Guest 2 cannot see Guest 1's report; attacker sees 0 reports
  const g2List = await getJson('/fn/listReports', guest2Token);
  assert.equal(g2List.status, 200, `g2List failed: ${JSON.stringify(g2List)}`);
  const g2Rows = g2List.json.rows ?? g2List.json.data?.rows ?? [];
  assert.equal(g2Rows.length, 1, `guest2 should only see its own report: ${JSON.stringify(g2Rows)}`);
  assert.equal(g2Rows[0].device_id, 'dev-bbbb-2222');

  const g2GetR1 = await getJson('/fn/getReport?id=rep-1', guest2Token);
  assert.equal(g2GetR1.json.row ?? g2GetR1.json.data?.row ?? null, null, `guest2 must not read rep-1: ${JSON.stringify(g2GetR1)}`);

  const attackerList = await getJson('/fn/listReports', otherToken);
  const attackerRows = attackerList.json.rows ?? attackerList.json.data?.rows ?? [];
  assert.equal(attackerRows.length, 0, `attacker must see 0 reports: ${JSON.stringify(attackerRows)}`);

  // 7. Admin sees BOTH reports, can filter by device_id, search via FTS5, and triage
  const adminList = await getJson('/fn/listReports', adminToken);
  const adminRows = adminList.json.rows ?? adminList.json.data?.rows ?? [];
  assert.equal(adminRows.length, 2, `admin should see 2 reports: ${JSON.stringify(adminRows)}`);

  const byDevice = await getJson('/fn/listReports?device_id=dev-aaaa-1111', adminToken);
  const byDeviceRows = byDevice.json.rows ?? byDevice.json.data?.rows ?? [];
  assert.equal(byDeviceRows.length, 1);
  assert.equal(byDeviceRows[0]._key ?? byDeviceRows[0].key, 'rep-1');

  const search = await getJson('/fn/searchReports?q=battery', adminToken);
  const searchRows = search.json.rows ?? search.json.data?.rows ?? [];
  assert.equal(searchRows.length, 1, `FTS5 search failed: ${JSON.stringify(search)}`);
  assert.equal(searchRows[0].device_id, 'dev-bbbb-2222');

  // 8. Only admin can change triage status
  const badTriage = await postJson('/v1/op/setTriageStatus', { idempotencyKey: 't-bad', id: 'rep-1', triage_status: 'triaged' }, otherToken);
  assert.equal(badTriage.json.accepted ?? false, false, `non-admin must not triage: ${JSON.stringify(badTriage)}`);

  const goodTriage = await postJson('/v1/op/setTriageStatus', { idempotencyKey: 't-ok', id: 'rep-1', triage_status: 'triaged' }, adminToken);
  assert.equal(goodTriage.status, 200, `admin triage failed: ${JSON.stringify(goodTriage)}`);
  assert.equal(goodTriage.json.accepted, true);

  console.log('ALL SNAPBACK 6 REPORTING BACKEND CHECKS PASSED (auth, claimAdmin, submitReport, idempotency, guest isolation, FTS5 search, admin triage)');
} finally {
  child.kill('SIGTERM');
  rmSync(dir, { recursive: true, force: true });
}
