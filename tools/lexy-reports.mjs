#!/usr/bin/env node
// Admin CLI for Lexy's Expo-hosted Snapback 6 diagnostic & feedback server.
//
// Admin credentials live in the macOS login keychain under service
// `LEXY_REPORTS_ADMIN` (account `admin@lexy.reports`) and are never printed
// or stored in git.
//
// Usage:
//   node tools/lexy-reports.mjs bootstrap
//   node tools/lexy-reports.mjs list [--trigger auto|user] [--status open|triaged|resolved|ignored] [--device <id>] [--limit 50]
//   node tools/lexy-reports.mjs search <query> [--trigger auto|user] [--status ...]
//   node tools/lexy-reports.mjs show <report-id>
//   node tools/lexy-reports.mjs triage <report-id> <open|triaged|resolved|ignored>
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';

const BASE_URL = (process.env.LEXY_REPORTS_URL || 'https://lexy-50920011-production-1mhb1n.sbh.expo.app').replace(/\/+$/, '');
const KEYCHAIN_SERVICE = 'LEXY_REPORTS_ADMIN';
const ADMIN_EMAIL = 'admin@lexy.reports';

function readKeychainPassword() {
  try {
    return execFileSync('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', ADMIN_EMAIL, '-w'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function writeKeychainPassword(password) {
  execFileSync('security', [
    'add-generic-password',
    '-U',
    '-l', 'Lexy Reports Admin',
    '-s', KEYCHAIN_SERVICE,
    '-a', ADMIN_EMAIL,
    '-w', password,
  ], { stdio: 'ignore' });
}

async function postJson(path, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(`${BASE_URL}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: r.status, json };
}

async function getJson(path, token) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const r = await fetch(`${BASE_URL}${path}`, { headers });
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: r.status, json };
}

function extractToken(json) {
  return json?.bearer_token ?? json?.token ?? json?.session?.token ?? null;
}

async function loginAdmin() {
  const password = readKeychainPassword();
  if (!password) {
    throw new Error(`No password in login keychain for ${KEYCHAIN_SERVICE}. Run: node tools/lexy-reports.mjs bootstrap`);
  }
  const r = await postJson('/auth/signin', { email: ADMIN_EMAIL, password });
  const token = extractToken(r.json);
  if (r.status !== 200 || !token) {
    throw new Error(`Admin login failed (HTTP ${r.status}): ${JSON.stringify(r.json)}`);
  }
  return token;
}

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--') && i + 1 < args.length) {
      flags[a.slice(2)] = args[++i];
    } else {
      positional.push(a);
    }
  }
  return { flags, positional };
}

function formatTime(ms) {
  if (!ms) return '—';
  return new Date(Number(ms)).toISOString().replace('T', ' ').slice(0, 19) + 'Z';
}

function safeParse(s) {
  if (!s || typeof s !== 'string') return null;
  try { return JSON.parse(s); } catch { return s; }
}

function printRowSummary(row) {
  const id = row._key ?? row.key ?? '?';
  const trig = row.trigger === 'user' ? 'USER' : 'AUTO';
  const status = row.triage_status ?? 'open';
  const dev = (row.device_id ?? '').slice(0, 8);
  const car = row.user_car || row.vehicle_summary || 'unknown car';
  const note = row.user_note ? ` | "${row.user_note.replace(/\s+/g, ' ').slice(0, 80)}"` : '';
  const err = row.error_summary ? ` | ${row.error_summary.replace(/\s+/g, ' ').slice(0, 80)}` : '';
  console.log(`${formatTime(row.created_at)}  [${trig}/${status}]  ${id}  dev:${dev}  ${row.category}  (${car})${note}${err}`);
}

const [cmd, ...rest] = process.argv.slice(2);
const { flags, positional } = parseFlags(rest);

switch (cmd) {
  case 'bootstrap': {
    let password = readKeychainPassword();
    let token = null;
    if (password) {
      const existing = await postJson('/auth/signin', { email: ADMIN_EMAIL, password });
      token = extractToken(existing.json);
    }
    if (!token) {
      password = randomBytes(24).toString('base64url');
      const signup = await postJson('/auth/signup', { email: ADMIN_EMAIL, password });
      token = extractToken(signup.json);
      if (signup.status !== 200 || !token) {
        throw new Error(`Admin signup failed (HTTP ${signup.status}): ${JSON.stringify(signup.json)}`);
      }
      writeKeychainPassword(password);
      console.log(`Created admin account ${ADMIN_EMAIL} and saved password in macOS login keychain (${KEYCHAIN_SERVICE}).`);
    } else {
      console.log(`Logged in to existing admin account ${ADMIN_EMAIL}.`);
    }
    const claim = await postJson('/v1/op/claimAdmin', { idempotencyKey: `claim-${randomUUID()}` }, token);
    if (claim.json?.accepted === true) {
      console.log(`Claimed immutable admin_seat on ${BASE_URL}.`);
    } else if (claim.json?.code === 'ADMIN_ALREADY_CLAIMED') {
      console.log(`admin_seat was already claimed on ${BASE_URL}. Verifying admin visibility...`);
      const check = await getJson('/fn/listReports?limit=1', token);
      if (check.status !== 200) throw new Error(`Admin query failed: ${JSON.stringify(check)}`);
      console.log('Verified admin query succeeded.');
    } else {
      throw new Error(`claimAdmin failed (HTTP ${claim.status}): ${JSON.stringify(claim.json)}`);
    }
    break;
  }
  case 'list': {
    const token = await loginAdmin();
    const qs = new URLSearchParams();
    if (flags.trigger) qs.set('trigger', flags.trigger);
    if (flags.status) qs.set('triage_status', flags.status);
    if (flags.device) qs.set('device_id', flags.device);
    if (flags.fingerprint) qs.set('fingerprint', flags.fingerprint);
    if (flags.limit) qs.set('limit', flags.limit);
    const suffix = qs.toString() ? `?${qs}` : '';
    const r = await getJson(`/fn/listReports${suffix}`, token);
    if (r.status !== 200) throw new Error(`listReports failed (HTTP ${r.status}): ${JSON.stringify(r.json)}`);
    const rows = r.json.rows ?? r.json.data?.rows ?? [];
    if (!rows.length) {
      console.log('No reports matched.');
      break;
    }
    for (const row of rows) printRowSummary(row);
    break;
  }
  case 'search': {
    const q = positional.join(' ').trim();
    if (!q) throw new Error('Usage: search <query>');
    const token = await loginAdmin();
    const qs = new URLSearchParams({ q });
    if (flags.trigger) qs.set('trigger', flags.trigger);
    if (flags.status) qs.set('triage_status', flags.status);
    const r = await getJson(`/fn/searchReports?${qs}`, token);
    if (r.status !== 200) throw new Error(`searchReports failed (HTTP ${r.status}): ${JSON.stringify(r.json)}`);
    const rows = r.json.rows ?? r.json.data?.rows ?? [];
    if (!rows.length) {
      console.log('No reports matched.');
      break;
    }
    for (const row of rows) printRowSummary(row);
    break;
  }
  case 'show': {
    const id = positional[0];
    if (!id) throw new Error('Usage: show <report-id>');
    const token = await loginAdmin();
    const r = await getJson(`/fn/getReport?id=${encodeURIComponent(id)}`, token);
    if (r.status !== 200) throw new Error(`getReport failed (HTTP ${r.status}): ${JSON.stringify(r.json)}`);
    const row = r.json.row ?? r.json.data?.row;
    if (!row) {
      console.log(`Report ${id} not found.`);
      process.exit(1);
    }
    console.log(JSON.stringify({
      id: row._key ?? row.key,
      created_at: formatTime(row.created_at),
      device_id: row.device_id,
      trigger: row.trigger,
      triage_status: row.triage_status,
      category: row.category,
      fingerprint: row.fingerprint,
      app_version: row.app_version,
      vehicle_summary: row.vehicle_summary,
      user_car: row.user_car,
      user_note: row.user_note,
      error_summary: row.error_summary,
      meta: safeParse(row.meta_json),
      trace: safeParse(row.trace_json),
      snapshots: safeParse(row.snapshots_json),
    }, null, 2));
    break;
  }
  case 'triage': {
    const [id, status] = positional;
    if (!id || !['open', 'triaged', 'resolved', 'ignored'].includes(status)) {
      throw new Error('Usage: triage <report-id> <open|triaged|resolved|ignored>');
    }
    const token = await loginAdmin();
    const r = await postJson('/v1/op/setTriageStatus', {
      idempotencyKey: `triage-${randomUUID()}`,
      id,
      triage_status: status,
    }, token);
    if (r.status !== 200 || !r.json?.accepted) {
      throw new Error(`setTriageStatus failed (HTTP ${r.status}): ${JSON.stringify(r.json)}`);
    }
    console.log(`Updated ${id} → ${status}`);
    break;
  }
  default:
    console.log('Usage: node tools/lexy-reports.mjs <bootstrap|list|search|show|triage>');
    process.exit(cmd ? 1 : 0);
}
