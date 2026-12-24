// Problem reports: a redacted record of the latest calls to Lexus, the reports that file themselves when Lexus answers
// what Lexy does not expect, and the ones that people send. A report waits in the database until the reporting server
// takes it. Nothing here fails a read or a write.
import type { Args, Result, SQLCommand } from './app.contract.d.ts';
import { choice, choiceRow, remember, withDatabase } from './database';
import {
  boundedJson, buildReport, defaultCarOf, fingerprintOf, formatReportPreview, redactAuthNode, redactText, redactUrl, redactValue,
  type Evidence, type Report,
} from './diagnostics';
import { host, succeeded, type Reply } from './host';
import { account, failure, HttpError, isDemo } from './lexus';
import { savedVehicle } from './readings';
import { httpStatus } from './session-log';
import { turn } from './turn';
import { list, message, number, parse, record, text } from './wire';

type Car = Result<'garage'>['car'];

const SERVER = 'https://lexy-50920011-production-1mhb1n.sbh.expo.app';
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const TRACE_LIMIT = 120;
const OUTBOX_LIMIT = 20;
const AUTOMATIC_PER_DAY = 8;
const SENT_PER_HOUR = 5;
const ATTEMPTS_LIMIT = 12;

// --- Records of calls ----------------------------------------------------------------

/** A call to Lexus. The latest success and the latest failure of each endpoint are kept. */
export interface Call {
  endpoint: string;
  url: string;
  method: 'GET' | 'POST' | 'PUT';
  at: number;
  /** What the trace says when it fails */
  failed: string;
  /** The car it is about; the saved one when left out */
  car?: Car;
  /** A report's category for a refusal; "api-error" when left out */
  category?: string;
  /** A report's name for the endpoint, when it has another */
  reportAs?: string;
  /** Whether a failure's status is one to report; each one is when left out */
  isUnexpected?(status: number): boolean;
}

/** What a call fills in as it goes */
export interface Trace {
  body?: unknown;
  detail: string;
  /** A refusal in a reply that says it succeeded */
  refused?: { error: string; report: string };
}

/** Runs a call, records how it went, and reports a failure. The demo's calls are neither recorded nor reported. */
export async function traced<T>(call: Call, run: (trace: Trace) => Promise<T>): Promise<T> {
  const trace: Trace = { detail: '' };
  if (isDemo()) {
    return run(trace);
  }
  const problem = { at: call.at, car: call.car, endpoint: call.reportAs ?? call.endpoint, category: call.category ?? 'api-error' };
  try {
    const answer = await run(trace);
    await recordCall(call, { ok: !trace.refused, status: 200, error: trace.refused?.error ?? '', body: trace.body, detail: trace.detail });
    if (trace.refused) {
      await reportProblem({ ...problem, status: 200, error: trace.refused.report });
    }
    return answer;
  } catch (e) {
    const { status, error } = failure(e);
    await recordCall(call, { ok: false, status, error, body: trace.body ?? (e instanceof HttpError ? e.body : undefined), detail: call.failed });
    // The device being offline is no one's to fix
    if (status !== 0 && (call.isUnexpected?.(status) ?? true)) {
      await reportProblem({ ...problem, status, error, ...(status === 200 ? { category: 'decode-error' } : {}) });
    }
    throw e;
  }
}

export async function recordCall(
  { endpoint, url, method, at }: Pick<Call, 'endpoint' | 'url' | 'method' | 'at'>,
  outcome: { ok: boolean; status: number; error: string; body: unknown; detail: string },
): Promise<void> {
  const { ok, status, body } = outcome;
  const error = redactText(outcome.error).slice(0, 500);
  const payload = body === undefined || body === null ? '' : boundedJson(endpoint === 'auth' ? redactAuthNode(body) : redactValue(body), 12_000);
  await withDatabase(db => db.write([
    ok ? {
      sql: `INSERT INTO api_snapshots (endpoint, ok, status, at, duration_ms, error, payload, fail_at, fail_status, fail_error, fail_payload)
        VALUES (?, 1, ?, ?, 0, ?, ?, 0, 0, '', '')
        ON CONFLICT (endpoint) DO UPDATE SET ok = 1, status = excluded.status, at = excluded.at, error = excluded.error, payload = excluded.payload`,
      params: [endpoint, status, at, error, payload],
    } : {
      sql: `INSERT INTO api_snapshots (endpoint, ok, status, at, duration_ms, error, payload, fail_at, fail_status, fail_error, fail_payload)
        VALUES (?, 0, ?, ?, 0, ?, '', ?, ?, ?, ?)
        ON CONFLICT (endpoint) DO UPDATE SET ok = 0, status = excluded.status, at = excluded.at, error = excluded.error,
          fail_at = excluded.fail_at, fail_status = excluded.fail_status, fail_error = excluded.fail_error,
          fail_payload = CASE excluded.fail_payload WHEN '' THEN fail_payload ELSE excluded.fail_payload END`,
      params: [endpoint, status, at, error, at, status, error, payload],
    },
    {
      sql: 'INSERT INTO diag_trace (at, kind, endpoint, method, status, duration_ms, detail, error) VALUES (?, ?, ?, ?, ?, 0, ?, ?)',
      params: [at, ok ? 'api-ok' : 'api-error', redactUrl(url), method, status, redactText(outcome.detail).slice(0, 300), error],
    },
    { sql: 'DELETE FROM diag_trace WHERE id NOT IN (SELECT id FROM diag_trace ORDER BY id DESC LIMIT ?)', params: [TRACE_LIMIT] },
  ])).catch(() => undefined);
}

// --- Reports that file themselves ------------------------------------------------------

/** Queues a report, once a day for the same problem and only so many a day in all */
export async function reportProblem(problem: { at: number; category: string; endpoint: string; status: number; error: string; car?: Car }): Promise<void> {
  const { at, category, endpoint, status, error } = problem;
  try {
    const car = problem.car ?? (await savedVehicle(account())).garage.car;
    const version = (await choice('app-version')) || 'unknown';
    const fingerprint = fingerprintOf([category, endpoint, String(status), error.slice(0, 60), car.brand, car.modelCode || car.modelName, car.generation, version]);
    const isNew = await withDatabase(async (db): Promise<boolean> => {
      const { rows } = await db.query('SELECT fingerprint FROM report_dedup WHERE last_sent_at > ?', [at - DAY_MS]);
      if (rows.length >= AUTOMATIC_PER_DAY || rows.some(([filed]) => filed === fingerprint)) {
        return false;
      }
      await db.write([
        { sql: 'DELETE FROM report_dedup WHERE last_sent_at < ?', params: [at - DAY_MS] },
        { sql: 'INSERT OR REPLACE INTO report_dedup (fingerprint, last_sent_at) VALUES (?, ?)', params: [fingerprint, at] },
      ]);
      return true;
    });
    if (isNew) {
      await enqueue(buildReport({
        ...await evidence(at, { appVersion: '', exactVersion: '', route: '', warning: '', online: true }, car),
        id: crypto.randomUUID(),
        trigger: 'auto',
        category,
        fingerprint,
        errorSummary: `${endpoint} (${httpStatus(status)}): ${error || 'failed'}`,
      }), at);
    }
  } catch {
    // Go without a report, as the call it is about has already answered
  }
}

// --- Reports that people send ----------------------------------------------------------

export async function diagnosticPreview(category: string, route: string, warning: string, online: boolean, appVersion: string, exactVersion: string, at: number): Promise<Result<'diagnosticPreview'>> {
  try {
    const { report, car } = await personsReport('preview', category, '', '', route, warning, online, appVersion, exactVersion, at);
    return { ok: true, deviceId: report.device_id, defaultCar: defaultCarOf(car), preview: formatReportPreview(report) };
  } catch {
    return { ok: false, deviceId: '', defaultCar: '', preview: '' };
  }
}

export async function submitFeedback(...form: Args<'submitFeedback'>): Promise<Result<'submitFeedback'>> {
  const at = form[8];
  try {
    if (!await mayReport(at)) {
      return {
        ok: false, delivered: false, reportId: '', deviceId: await deviceId(), preview: '',
        error: 'You’ve sent several reports in the last hour. Please wait a bit before sending another.',
      };
    }
    const { report } = await personsReport(crypto.randomUUID(), ...form);
    // Keep the report before sending it, so that neither a server that is down nor the app closing loses it
    await enqueue(report, at);
    const { accepted } = await send(report, 8000);
    if (accepted) {
      await drop(report.id);
      await keepBackoff(0, 0);
    }
    return { ok: true, delivered: accepted, reportId: report.id, deviceId: report.device_id, preview: formatReportPreview(report), error: '' };
  } catch (e) {
    return { ok: false, delivered: false, reportId: '', deviceId: '', preview: '', error: message(e) };
  }
}

async function personsReport(id: string, ...form: Args<'submitFeedback'>): Promise<{ report: Report; car: Car }> {
  const [category, userNote, userCar, route, warning, online, appVersion, exactVersion, at] = form;
  const content = await evidence(at, { appVersion, exactVersion, route, warning, online });
  const { car } = content;
  const fingerprint = fingerprintOf(['user', category, car.modelCode || car.modelName || 'none']);
  return { report: buildReport({ ...content, id, trigger: 'user', category, fingerprint, userNote, userCar, errorSummary: warning }), car };
}

async function mayReport(at: number): Promise<boolean> {
  const sent = list(parse((await choice('user-report-times')) ?? '')).map(number).filter(time => time > 0 && at - time < HOUR_MS);
  if (sent.length >= SENT_PER_HOUR) {
    return false;
  }
  await remember('user-report-times', JSON.stringify([...sent, at]));
  return true;
}

// --- What a report shows -----------------------------------------------------------------

interface Shown {
  appVersion: string;
  exactVersion: string;
  route: string;
  warning: string;
  online: boolean;
}

async function evidence(at: number, { appVersion, exactVersion, route, warning, online }: Shown, about?: Car): Promise<Evidence> {
  const saved = await savedVehicle(account());
  // Go back a day, or to this launch when it began before that
  const launch = turn.runtimeLaunchAt || number(await choice('launch-at'));
  const since = launch > 0 ? Math.min(launch, at - DAY_MS) : at - DAY_MS;
  const kept = await withDatabase(async db => ({
    calls: await db.query('SELECT at, kind, endpoint, method, status, detail, error FROM diag_trace WHERE at >= ? ORDER BY id DESC LIMIT ?', [since, TRACE_LIMIT]),
    events: await db.query('SELECT at, kind, detail FROM session_log WHERE at >= ? ORDER BY id DESC LIMIT 80', [since]),
    snapshots: await db.query('SELECT endpoint, ok, status, at, error, payload, fail_at, fail_status, fail_error, fail_payload FROM api_snapshots'),
  })).catch(() => null);
  const body = (row: unknown): unknown => parse(text(row));
  return {
    at,
    deviceId: await deviceId(),
    app: {
      version: appVersion || (await choice('app-version')) || 'unknown',
      exactVersion: exactVersion || (await choice('exact-version')) || 'unknown',
      demo: isDemo(),
      signedIn: account() !== '',
      route,
      warning,
      online,
      visibility: 'visible',
    },
    device: await device(),
    car: about ?? saved.garage.car,
    saved,
    trace: kept?.calls.rows.map(([at, kind, endpoint, method, status, detail, error]) => ({
      at: number(at), kind: text(kind), endpoint: text(endpoint), method: text(method), status: number(status), detail: text(detail), error: text(error),
    })) ?? [],
    sessionEvents: kept?.events.rows.map(([at, kind, detail]) => ({ at: number(at), kind: text(kind), detail: text(detail) })) ?? [],
    snapshots: kept?.snapshots.rows.map(([endpoint, ok, status, at, error, payload, failAt, failStatus, failError, failPayload]) => ({
      endpoint: text(endpoint), ok: number(ok) === 1, status: number(status), at: number(at), error: text(error), payload: body(payload),
      failAt: number(failAt), failStatus: number(failStatus), failError: text(failError), failPayload: body(failPayload),
    })) ?? [],
  };
}

async function device(): Promise<Evidence['device']> {
  const found = await host.native({ op: 'device' }).catch(() => ({}));
  const { model, hardwareId, osVersion, locale, timezone } = record(found);
  return { model: text(model) || 'iPhone', hardwareId: text(hardwareId), osVersion: text(osVersion), locale: text(locale), timezone: text(timezone) };
}

/** A random name for the device, which only tells whether two reports came from the same one. It outlives a sign-out. */
async function deviceId(): Promise<string> {
  const known = await choice('device-id');
  if (known) {
    return known;
  }
  const created = crypto.randomUUID();
  await remember('device-id', created);
  return created;
}

// --- The queue ----------------------------------------------------------------------------

/** Sends a few of the oldest queued reports, and backs off when the server cannot take one */
export async function flushReports(appVersion: string, exactVersion: string, at: number): Promise<boolean> {
  try {
    const versions = [['app-version', appVersion], ['exact-version', exactVersion]].filter(([, version]) => version);
    await withDatabase(db => db.write(versions.map(([key, version]) => choiceRow(key, version)))).catch(() => undefined);
    const queued = await withDatabase(db => db.query('SELECT id, payload, attempts, next_try_at FROM report_outbox ORDER BY created_at ASC LIMIT 3'));
    const backoff = record(parse((await choice('reports-backoff')) ?? ''));
    if (!queued.rows.length || number(backoff.nextTryAt) > at) {
      return true;
    }
    let failures = number(backoff.failures);
    for (const [key, payload, attempts, nextTryAt] of queued.rows) {
      if (number(nextTryAt) > at) {
        continue;
      }
      const id = text(key), tries = number(attempts) + 1, report = parse(text(payload));
      const { accepted, canRetry, retryAfterMs } = report ? await send(report as Report, 6000) : { accepted: false, canRetry: false, retryAfterMs: 0 };
      if (accepted) {
        failures = 0;
      }
      if (!canRetry || tries >= ATTEMPTS_LIMIT) {
        await drop(id);
        continue;
      }
      failures++;
      const next = at + Math.max(delayAfter(failures), retryAfterMs);
      await withDatabase(db => db.write([{ sql: 'UPDATE report_outbox SET attempts = ?, next_try_at = ? WHERE id = ?', params: [tries, next, id] }])).catch(() => undefined);
      await keepBackoff(failures, next);
      return true;
    }
    if (failures === 0 && number(backoff.failures) > 0) {
      await keepBackoff(0, 0);
    }
    return true;
  } catch {
    return false;
  }
}

const delayAfter = (failures: number): number => [5 * MINUTE_MS, 15 * MINUTE_MS, HOUR_MS].at(failures - 1) ?? 4 * HOUR_MS;

async function keepBackoff(failures: number, nextTryAt: number): Promise<void> {
  await remember('reports-backoff', JSON.stringify({ failures, nextTryAt }));
}

async function enqueue(report: Report, at: number): Promise<void> {
  await withDatabase(async (db): Promise<void> => {
    await db.write([{
      sql: 'INSERT OR REPLACE INTO report_outbox (id, trigger, fingerprint, payload, attempts, next_try_at, created_at) VALUES (?, ?, ?, ?, 0, ?, ?)',
      params: [report.id, report.trigger, report.fingerprint, JSON.stringify(report), at, at],
    }]);
    // Drop the oldest over the limit, a person's only once no automatic one is left
    const { rows } = await db.query("SELECT id FROM report_outbox ORDER BY trigger = 'auto' DESC, created_at ASC");
    if (rows.length > OUTBOX_LIMIT) {
      await db.write(rows.slice(0, rows.length - OUTBOX_LIMIT).map(([id]) => deletion(text(id))));
    }
  }).catch(() => undefined);
}

async function drop(id: string): Promise<void> {
  await withDatabase(db => db.write([deletion(id)])).catch(() => undefined);
}

const deletion = (id: string): SQLCommand => ({ sql: 'DELETE FROM report_outbox WHERE id = ?', params: [id] });

// --- The reporting server -------------------------------------------------------------------

async function send(report: Report, timeout: number): Promise<{ accepted: boolean; canRetry: boolean; retryAfterMs: number }> {
  const later = { accepted: false, canRetry: true, retryAfterMs: 0 };
  const submit = (token: string): Promise<Reply> => post('/v1/op/submitReport', { idempotencyKey: report.id, ...report }, timeout, token);
  try {
    let token = (await choice('reports-guest-token')) || await guestToken(timeout);
    let reply = token ? await submit(token) : null;
    if (reply?.status === 401 || reply?.status === 403) {
      token = await guestToken(timeout);
      reply = token ? await submit(token) : null;
    }
    if (!reply) {
      return later;
    }
    const { accepted, code, reasonName } = record(parse(reply.body));
    const retryAfterMs = Math.max(0, number(reply.headers['retry-after'])) * 1000;
    if (!succeeded(reply)) {
      return { accepted: false, canRetry: reply.status >= 500 || reply.status === 429 || reply.status === 408, retryAfterMs };
    }
    if (accepted === true || code === 'DUPLICATE_REPORT') {
      return { accepted: true, canRetry: false, retryAfterMs: 0 };
    }
    // Any other refusal is of the report itself, which would be refused again
    return { accepted: false, canRetry: ['RATE_LIMIT', 'ADMIN_NOT_INITIALIZED'].includes(text(code) || text(reasonName)), retryAfterMs };
  } catch {
    return later;
  }
}

async function guestToken(timeout: number): Promise<string> {
  try {
    const reply = await post('/auth/guest', {}, timeout);
    const { bearer_token: bearer, token, session } = record(parse(succeeded(reply) ? reply.body : ''));
    const found = text(bearer) || text(token) || text(record(session).token);
    if (found) {
      await remember('reports-guest-token', found);
    }
    return found;
  } catch {
    return '';
  }
}

function post(path: string, body: object, timeout: number, token = ''): Promise<Reply> {
  return host.send(`${SERVER}${path}`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    timeout,
  });
}
