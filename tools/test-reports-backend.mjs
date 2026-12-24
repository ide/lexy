#!/usr/bin/env node
// Tests the server that keeps problem reports, over HTTP as the Exact app (reports.ts) and lexy-reports.mjs use it.
// Run `npm ci` in exact/reports-backend first.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { test } from 'node:test';

const folder = resolve(import.meta.dirname, '../exact/reports-backend');
const { startDev } = await import(createRequire(resolve(folder, 'package.json')).resolve('@expo/snapback6/test'));

const BATTERY = { device_id: 'dev-bbbb-2222', trigger: 'user', category: 'car-data', user_note: 'The battery range is not showing up' };

/** A server of its own for the test, with two installs, someone with a password, and the admin */
async function open(t, { isClaimed = true } = {}) {
  const server = await startDev({ schema: resolve(folder, 'schema.ts') });
  t.after(() => server.stop());
  const people = {
    install: await person(server, 'guest'), other: await person(server, 'guest'),
    stranger: await person(server, 'signup', 'stranger@example.com'), admin: await person(server, 'signup', 'admin@example.com'),
  };
  if (isClaimed) {
    assert.equal(await people.admin.do('claimAdmin'), 'OK');
  }
  return { ...people, server };
}

async function person(server, way, email) {
  const { token } = await ask(server, `/auth/${way}`, { body: email ? { email, password: 'a-long-password' } : {} });
  let count = 0;
  return {
    /** Runs an operation, and answers its code, which is OK when the server accepts it */
    async do(op, params = {}, key = `${token}-${++count}`) {
      const { accepted, code } = await ask(server, `/v1/op/${op}`, { token, body: { idempotencyKey: key, ...params } });
      assert.equal(accepted, code === 'OK', code);
      return code;
    },
    /** Submits a report as the app does, which uses its ID as the key */
    report(id, fields = {}, key = id) {
      return this.do('submitReport', { id, device_id: 'dev-aaaa-1111', trigger: 'auto', category: 'decode-error', fingerprint: 'status', app_version: '1.0.1 (95)', ...fields }, key);
    },
    async find(query) {
      const { rows } = await ask(server, `/fn/${query}`, { token });
      return rows.map(({ key }) => key).toSorted();
    },
    async read(id) {
      const { row } = await ask(server, `/fn/getReport?id=${id}`, { token });
      return row;
    },
  };
}

async function ask({ url }, path, { token, body }) {
  const headers = { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) };
  const reply = await fetch(url + path, { method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body) });
  const text = await reply.text();
  assert.equal(reply.status, 200, `${path}: ${text}`);
  return JSON.parse(text);
}

test('the admin seat goes once, to someone with a password', async t => {
  const { install, stranger, admin } = await open(t, { isClaimed: false });
  assert.equal(await install.do('claimAdmin'), 'FORBIDDEN');
  assert.equal(await admin.do('claimAdmin'), 'OK');
  assert.equal(await stranger.do('claimAdmin'), 'ADMIN_ALREADY_CLAIMED');
});

test('a report needs an admin to read it', async t => {
  const { install, admin } = await open(t, { isClaimed: false });
  // The app tries again on this code
  assert.equal(await install.report('one'), 'ADMIN_NOT_INITIALIZED');
  assert.equal(await admin.do('claimAdmin'), 'OK');
  assert.equal(await install.report('one', {}, 'again'), 'OK');
});

test('a report that is sent again is kept once', async t => {
  const { install } = await open(t);
  assert.equal(await install.report('one'), 'OK');
  assert.equal(await install.report('one'), 'OK');
  // The app counts this one as delivered
  assert.equal(await install.report('one', {}, 'another key'), 'DUPLICATE_REPORT');
  assert.deepEqual(await install.find('listReports'), ['one']);
});

test('only its install and the admin see a report', async t => {
  const { install, other, stranger, admin, server } = await open(t);
  await install.report('one');
  await other.report('two', BATTERY);
  for (const [who, seen] of [[install, ['one']], [other, ['two']], [stranger, []], [admin, ['one', 'two']]]) {
    assert.deepEqual(await who.find('listReports'), seen);
    assert.deepEqual(await who.find('searchReports?q=battery'), seen.filter(id => id === 'two'));
    for (const id of ['one', 'two']) {
      assert.equal((await who.read(id))?.key, seen.includes(id) ? id : undefined);
    }
  }
  assert.equal((await fetch(`${server.url}/fn/listReports`)).status, 401);
});

test('the admin finds reports by device and state, and alone changes the state', async t => {
  const { install, other, stranger, admin } = await open(t);
  await install.report('one');
  await other.report('two', BATTERY);
  assert.deepEqual(await admin.find('listReports?device_id=dev-aaaa-1111'), ['one']);
  for (const who of [install, stranger]) {
    assert.equal(await who.do('setTriageStatus', { id: 'one', triage_status: 'ignored' }), 'FORBIDDEN');
  }
  assert.equal((await admin.read('one')).triage_status, 'open');
  assert.equal(await admin.do('setTriageStatus', { id: 'one', triage_status: 'triaged' }), 'OK');
  assert.deepEqual(await admin.find('listReports?triage_status=triaged'), ['one']);
  assert.equal(await admin.do('setTriageStatus', { id: 'none', triage_status: 'triaged' }), 'REPORT_NOT_FOUND');
});
