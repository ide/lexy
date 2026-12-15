// Checks for diagnostics redaction, auto-filing, anonymous device_id
// correlation, outbox persistence, and zero-impact reporting server downtime.
import assert from 'node:assert/strict';
import { installServices, setReportsTransport, sources } from './data';
import { maskVin, redactAuthNode, redactText, redactValue, sha256Hex } from './diagnostics';
import { memoryStorage, memoryStore } from './check-support';

// 1. Pure redaction checks
const sampleVin = 'JTHBA1D25T5012345';
const masked = maskVin(sampleVin);
assert.match(masked, /^JTH••••••T \[[0-9a-f]{6}\]$/);
assert.ok(!masked.includes('5012345'), 'serial digits must never appear in masked VIN');
assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');

const scrubbed = redactValue({
  vin: sampleVin,
  guid: 'customer-guid-9999',
  subscriberGuid: 'sub-guid-8888',
  nickName: 'James Secret Car',
  email: 'driver@example.com',
  phone: '+1 (415) 555-0199',
  latitude: 37.3346,
  longitude: -122.009,
  zeroLat: 0,
  access_token: 'super-secret-token',
  modelName: 'bZ4X',
  generation: '24MM',
  telemetry: {
    odo: { value: 4120, unit: 'mi' },
    batterySoc: { value: 82, unit: '%' },
  },
  note: `Driver driver@example.com called +1-415-555-0199 with Bearer abc123def456 for ${sampleVin} at https://example.com/path?token=secret`,
}) as Record<string, unknown>;

const scrubbedText = JSON.stringify(scrubbed);
for (const forbidden of [sampleVin, '5012345', 'customer-guid-9999', 'sub-guid-8888', 'James Secret Car', 'driver@example.com', '555-0199', '37.3346', '-122.009', 'super-secret-token', 'abc123def456', 'token=secret']) {
  assert.ok(!scrubbedText.includes(forbidden), `redacted payload leaked "${forbidden}": ${scrubbedText}`);
}
assert.equal(scrubbed.latitude, '[redacted-coord:present]');
assert.equal(scrubbed.longitude, '[redacted-coord:present]');
assert.equal(scrubbed.modelName, 'bZ4X');
assert.equal(scrubbed.generation, '24MM');
assert.ok(redactText('https://onecdn.telematicsct.com/v1/status?secret=1').endsWith('/v1/status'));

// Auth node redaction preserves callback structure while stripping authId, tokenId, inputs, and PII
const authNode = redactAuthNode({
  authId: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345',
  tokenId: 'sso-secret-token',
  stage: 'OTP',
  callbacks: [
    {
      type: 'ChoiceCallback',
      output: [
        { name: 'prompt', value: 'Choose delivery' },
        { name: 'choices', value: ['Email (j***@example.com)', 'SMS (***-***-1234)'] },
      ],
      input: [{ name: 'IDToken1', value: 'user-secret-choice' }],
    },
  ],
});
const authText = JSON.stringify(authNode);
assert.ok(!authText.includes('eyJhbGciOiJIUzI1NiJ9'));
assert.ok(!authText.includes('sso-secret-token'));
assert.ok(!authText.includes('user-secret-choice'));
assert.ok(!authText.includes('j***@example.com'));
assert.ok(authText.includes('ChoiceCallback'));
assert.equal(authNode.hasAuthId, true);
assert.equal(authNode.hasTokenId, true);

// 2. End-to-end auto-filing, deduplication, anonymous device_id across sign-out,
// and zero-impact behavior when the reporting server is down
const store = memoryStore();
const { storage } = memoryStorage();
const deviceModule = {
  available: true,
  call: () => ({ ok: true }),
  later: async (req: Record<string, unknown>) => {
    if (req.op === 'device') {
      return { model: 'iPhone', osVersion: 'iOS 27.1', hardwareId: 'iPhone18,2', locale: 'en_US', timezone: 'America/Los_Angeles' };
    }
    return {};
  },
  watch: () => {},
};
installServices(store, storage, deviceModule);

// Seed a real (non-demo) signed-in session with an ID token containing extension_tmsguid
const fakeIdToken = [
  Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url'),
  Buffer.from(JSON.stringify({ extension_tmsguid: 'real-guid-12345', exp: 4102444800 })).toString('base64url'),
  'sig',
].join('.');
store.set('lexy.lexus', JSON.stringify({
  accessToken: 'live-access-token',
  refreshToken: 'live-refresh-token',
  idToken: fakeIdToken,
  expiresAt: 4102444800_000,
}));

// Stub global fetch for Lexus API: EV status response omits `fugage` (decode mismatch!)
const originalFetch = globalThis.fetch;
let lexusMode: 'ev-missing-fugage' | 'offline' = 'ev-missing-fugage';
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input);
  if (lexusMode === 'offline') {
    throw new TypeError('Network request failed');
  }
  if (url.includes('/oneapi/v2/vehicle/guid')) {
    return new Response(JSON.stringify({
      payload: [{
        vin: sampleVin,
        brand: 'T',
        generation: '24MM',
        region: 'US',
        asiCode: 'A1',
        hwType: 'HW',
        nickName: 'My Secret bZ4X',
        modelName: 'bZ4X',
        modelYear: '2025',
        displayModelDescription: '2025 bZ4X Limited',
        color: 'Wind Chill Pearl',
        image: 'https://delivery.vcr.assetscs.toyota.com/car.png?sig=secret',
        fuelType: 'E',
        grade: 'Limited',
        modelCode: '2870',
        extendedCapabilities: { doorLockUnlockCapable: true },
      }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (url.includes('/v1/remote/route/status')) {
    return new Response(JSON.stringify({
      payload: {
        status: {
          occurrenceDate: '2026-12-14T20:00:00Z',
          latitude: 37.3346,
          longitude: -122.009,
          telemetry: {
            // EV omits fugage; sends evBattery instead
            evBattery: { value: 78, unit: '%' },
            rage: { value: 192, unit: 'mi' },
            odo: { value: 4120, unit: 'mi' },
          },
          vehicleStatus: [],
        },
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return new Response('{}', { status: 404 });
}) as typeof fetch;

// Reporting server starts DOWN (returns 503 / throws)
let serverUp = false;
const uploadedReports: Record<string, unknown>[] = [];
setReportsTransport(async (url, init) => {
  if (!serverUp) {
    throw new TypeError('Reporting server unreachable');
  }
  if (url.endsWith('/auth/guest')) {
    return new Response(JSON.stringify({ bearer_token: 'guest-tok-1' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (url.endsWith('/v1/op/submitReport')) {
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer guest-tok-1');
    const body = JSON.parse(String(init.body));
    uploadedReports.push(body);
    return new Response(JSON.stringify({ accepted: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return new Response('{}', { status: 404 });
});

const evCar = {
  vin: sampleVin,
  brand: 'T',
  generation: '24MM',
  region: 'US',
  asiCode: 'A1',
  hwType: 'HW',
  nickName: 'My Secret bZ4X',
  modelName: 'bZ4X',
  modelYear: '2025',
  description: '2025 bZ4X Limited',
  color: 'Wind Chill Pearl',
  image: 'https://delivery.vcr.assetscs.toyota.com/car.png?sig=secret',
  fuelType: 'E',
  grade: 'Limited',
  modelCode: '2870',
  capabilities: ['doorLockUnlockCapable'],
};

try {
  const t0 = 1_800_000_000_000;
  // Discover EV into SQLite first (also verifies garage snapshot redaction)
  const g = await sources.garage(true, 1, t0 - 1000);
  assert.equal(g.ok, true);
  assert.equal(g.car.modelName, 'bZ4X');
  // Trigger decode error twice — should auto-file ONCE (deduped) and NOT fail or block even with reporting server down
  const st1 = await sources.status(evCar.vin, evCar, 1, t0);
  assert.equal(st1.ok, false);
  assert.match(st1.error, /incomplete status snapshot/i);
  const st2 = await sources.status(evCar.vin, evCar, 2, t0 + 1000);
  assert.equal(st2.ok, false);

  // Plain offline error should NOT auto-file another report
  lexusMode = 'offline';
  const stOffline = await sources.status(evCar.vin, evCar, 3, t0 + 2000);
  assert.equal(stOffline.ok, false);
  assert.equal(stOffline.status, 0);

  // Preview shows anonymous device_id, defaultCar, redacted EV payload, and 1 queued auto-report
  const prev = await sources.diagnosticPreview('car-data', 'My bZ4X is not loading', '', 'status', 'Couldn’t refresh', true, '1.0.1 (95)', 'exact-test', t0 + 3000);
  assert.equal(prev.ok, true);
  assert.ok(prev.deviceId.length >= 8);
  assert.equal(prev.defaultCar, '2025 Toyota bZ4X Limited');
  assert.equal(prev.pendingCount, 1, 'should have exactly 1 deduped auto-report queued');
  assert.ok(prev.preview.includes('evBattery'), 'raw failing EV payload must be captured');
  assert.ok(!prev.preview.includes(sampleVin), 'raw VIN must never appear in preview');
  assert.ok(!prev.preview.includes('My Secret bZ4X'), 'nickname must never appear in preview');
  assert.ok(!prev.preview.includes('37.3346'), 'GPS coordinates must never appear in preview');

  // Flush while reporting server is down: returns cleanly with zero impact and sets backoff
  const flushDown = await sources.flushReports('1.0.1 (95)', 'exact-test', t0 + 4000);
  assert.equal(flushDown.ok, true);
  assert.equal(flushDown.sent, 0);
  assert.equal(flushDown.pending, 1);

  // User submits manual feedback while server is still down: saved locally, delivered=false, zero crash
  const fbOffline = await sources.submitFeedback('car-data', 'Charge % missing on bZ4X', '2025 Toyota bZ4X Limited', 'status', 'Couldn’t refresh', true, '1.0.1 (95)', 'exact-test', t0 + 5000);
  assert.equal(fbOffline.ok, true);
  assert.equal(fbOffline.delivered, false);
  assert.ok(fbOffline.reportId.length > 0);
  assert.equal(fbOffline.deviceId, prev.deviceId);

  // Now bring reporting server UP and flush after backoff window
  serverUp = true;
  const flushUp = await sources.flushReports('1.0.1 (95)', 'exact-test', t0 + 10 * 60 * 1000);
  assert.equal(flushUp.ok, true);
  assert.equal(flushUp.sent, 2, 'both queued auto and user reports should deliver');
  assert.equal(flushUp.pending, 0);
  assert.equal(uploadedReports.length, 2);

  const [autoRep, userRep] = uploadedReports;
  assert.equal(autoRep.trigger, 'auto');
  assert.equal(autoRep.category, 'decode-error');
  assert.equal(userRep.trigger, 'user');
  assert.equal(userRep.user_note, 'Charge % missing on bZ4X');
  assert.equal(userRep.user_car, '2025 Toyota bZ4X Limited');
  assert.equal(autoRep.device_id, userRep.device_id, 'reports from the same device must share anonymous device_id');
  assert.ok(String(autoRep.snapshots_json).includes('evBattery'), 'auto-filed report must include raw redacted EV payload');
  assert.ok(!JSON.stringify(uploadedReports).includes(sampleVin));
  assert.ok(!JSON.stringify(uploadedReports).includes('real-guid-12345'));

  // Anonymous device_id survives sign-out
  await sources.signOut(t0 + 11 * 60 * 1000);
  const prevAfterSignOut = await sources.diagnosticPreview('sign-in', '', '', 'status', '', true, '1.0.1 (95)', 'exact-test', t0 + 12 * 60 * 1000);
  assert.equal(prevAfterSignOut.deviceId, prev.deviceId, 'device_id must persist across sign-out');

  // Live feedback delivery when server is up
  const fbOnline = await sources.submitFeedback('sign-in', 'Could not sign in', '2026 Toyota Camry', 'status', '', true, '1.0.1 (95)', 'exact-test', t0 + 13 * 60 * 1000);
  assert.equal(fbOnline.ok, true);
  assert.equal(fbOnline.delivered, true);
  assert.equal(uploadedReports.length, 3);
  assert.equal(uploadedReports[2].device_id, prev.deviceId);

  // Client-side manual report rate limit: 5 reports per hour per device (we already sent 2 in this hour: fbOffline + fbOnline)
  for (let i = 0; i < 3; i++) {
    const okMore = await sources.submitFeedback('other', `Note ${i}`, '2026 Toyota Camry', 'settings', '', true, '1.0.1 (95)', 'exact-test', t0 + (14 + i) * 60 * 1000);
    assert.equal(okMore.ok, true);
  }
  const rateLimited = await sources.submitFeedback('other', 'Too many reports', '2026 Toyota Camry', 'settings', '', true, '1.0.1 (95)', 'exact-test', t0 + 18 * 60 * 1000);
  assert.equal(rateLimited.ok, false);
  assert.match(rateLimited.error, /last hour/i);

  // Session event time window: current launch + up to 24h prior (and >24h only when launched >24h ago)
  const hr = 60 * 60 * 1000;
  const now = t0 + 50 * hr;
  // Seed session_log rows at -40h, -30h, -12h, and -1h relative to `now`
  const db = await storage.sqlite.open('app:/data/lexy.db');
  await db.transaction([
    { sql: 'DELETE FROM session_log' },
    { sql: 'INSERT INTO session_log (at, kind, detail) VALUES (?, ?, ?)', params: [now - 40 * hr, 'refreshed', 'ev-40h'] },
    { sql: 'INSERT INTO session_log (at, kind, detail) VALUES (?, ?, ?)', params: [now - 30 * hr, 'refreshed', 'ev-30h'] },
    { sql: 'INSERT INTO session_log (at, kind, detail) VALUES (?, ?, ?)', params: [now - 12 * hr, 'refreshed', 'ev-12h'] },
    { sql: 'INSERT INTO session_log (at, kind, detail) VALUES (?, ?, ?)', params: [now - 1 * hr, 'refreshed', 'ev-1h'] },
  ]);
  await db.close();

  // Case A: app launched 2h ago → keeps last 24h (-12h, -1h), drops -30h and -40h
  await sources.session(now - 2 * hr);
  const recentLaunch = await sources.diagnosticPreview('other', '', '', 'settings', '', true, '1.0.1 (98)', 'exact-test', now);
  assert.ok(recentLaunch.preview.includes('ev-1h'));
  assert.ok(recentLaunch.preview.includes('ev-12h'));
  assert.ok(!recentLaunch.preview.includes('ev-30h'), 'recent launch must drop session events older than 24h');
  assert.ok(!recentLaunch.preview.includes('ev-40h'));

  // Case B: app launched 36h ago → keeps all events since launch (-30h, -12h, -1h), still drops -40h
  await sources.session(now - 36 * hr);
  const longLaunch = await sources.diagnosticPreview('other', '', '', 'settings', '', true, '1.0.1 (98)', 'exact-test', now);
  assert.ok(longLaunch.preview.includes('ev-30h'), 'launch >24h ago must keep all events since launch');
  assert.ok(longLaunch.preview.includes('ev-12h'));
  assert.ok(longLaunch.preview.includes('ev-1h'));
  assert.ok(!longLaunch.preview.includes('ev-40h'), 'events before launch and >24h ago must still be dropped');

  console.log('PASS diagnostics: PII redaction, auth node scrubbing, EV decode auto-filing, 24h dedup, rate limiting, server-down zero-impact outbox, session time window, and cross-sign-out device_id correlation');
} finally {
  globalThis.fetch = originalFetch;
  setReportsTransport(null);
}
