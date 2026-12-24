// The OAuth client on its own: what it takes from a provider, and when it renews, keeps or ends a session
import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import type { Reply, Request } from '../../lexy/host';
import { oauth, OAuthError, type OAuthEvent, type OAuthRetries, type OAuthResult, type OAuthStore } from '../../lexy/oauth';
import type { Json } from '../../lexy/wire';
import { jwt, keepRefreshToken, print, reply } from './support';

const NOW = Date.parse('2026-12-23T08:00:00Z');
const API = 'https://api.example/car';
const CLAIMS = { iss: 'https://id.example', sub: 'user-1', aud: 'app', iat: NOW / 1000, exp: NOW / 1000 + 3600 };
const dated = (at: number): Record<string, string> => ({ date: new Date(at).toUTCString() });

/** A provider and an API behind the client, with the Keychain item that the client keeps */
class Provider {
  readonly requests: { url: string; form: Record<string, string>; request: Request }[] = [];
  readonly events: OAuthEvent[] = [];
  readonly items = new Map<string, string>();
  retries: OAuthRetries = { refused: [], revocations: [] };
  nonce = '';
  /** Answers the token endpoint, the revocation endpoint and the API */
  token: () => Reply = () => this.tokens();
  revocation: () => Reply = () => reply(200, {});
  api: (token: string) => Reply = () => reply(200, 'ok');
  private count = 0;

  readonly store: OAuthStore = {
    get: name => this.items.get(name) ?? null,
    set: (name, value) => { this.items.set(name, value); },
    forget: name => { this.items.delete(name); },
  };

  get client(): ReturnType<typeof oauth> {
    return oauth({
      issuer: 'https://id.example',
      endpoints: { token: 'https://id.example/token', revocation: 'https://id.example/revoke' },
      clientId: 'app',
      scopes: ['openid', 'cars'],
      callback: 'app:/callback',
      key: 'session',
      expiredStatus: [401, 403],
      send: async (url, request) => {
        this.requests.push({ url, request, form: Object.fromEntries(new URLSearchParams(request.body)) });
        const answer = url === API ? this.api(request.headers.Authorization) : url.endsWith('/token') ? this.token() : this.revocation();
        if (request.renews) {
          keepRefreshToken(this.items, request.renews, answer);
        }
        return answer;
      },
      log: event => { this.events.push(event); },
    }, this.retries);
  }

  /** New tokens, with an ID token for the sign-in under way */
  tokens(claims: Json = {}, fields: Json = {}, headers = dated(NOW)): Reply {
    this.count++;
    return reply(200, {
      access_token: `access-${this.count}`, refresh_token: `refresh-${this.count}`, token_type: 'Bearer', expires_in: 3600,
      id_token: jwt({ ...CLAIMS, nonce: this.nonce, ...claims }), ...fields,
    }, headers);
  }

  /** Signs in, by way of `back` in place of the address with a code */
  signIn(back = 'app:/callback?code=c&state=STATE'): Promise<OAuthResult> {
    return this.client.signIn(this.store, async parameters => {
      this.nonce = parameters.nonce;
      return back.replaceAll('STATE', parameters.state);
    });
  }

  read(): Promise<Reply> {
    return this.client.fetch(this.store, API, { method: 'GET', headers: { VIN: 'VIN1' } });
  }

  get kept(): Json {
    return JSON.parse(this.items.get('session') ?? '{}');
  }

  /** How many times the client asked for a token */
  get exchanges(): number {
    return this.requests.filter(({ url }) => url.endsWith('/token')).length;
  }
}

async function signedIn(): Promise<Provider> {
  const provider = new Provider();
  assert.deepEqual(await provider.signIn(), { ok: true, code: '', error: '', status: 0 });
  return provider;
}

/** What `read` fails with */
async function failed(provider: Provider): Promise<OAuthError> {
  const e = await provider.read().then(() => assert.fail('the read answered'), (e: unknown) => e);
  assert(e instanceof OAuthError, String(e));
  return e;
}

// --- Signing in

test('a sign-in proves itself with PKCE and keeps what the provider grants', async () => {
  const provider = new Provider(), asked: Record<string, string>[] = [];
  for (let i = 0; i < 2; i++) {
    await provider.client.signIn(provider.store, async parameters => {
      asked.push(parameters);
      provider.nonce = parameters.nonce;
      return `app:/callback?code=c&state=${parameters.state}`;
    });
  }
  const [{ state, nonce, code_challenge: challenge, ...rest }, second] = asked;
  assert.deepEqual(rest, { response_type: 'code', client_id: 'app', redirect_uri: 'app:/callback', scope: 'openid cars', code_challenge_method: 'S256' });
  const { form, request } = provider.requests[0], { code_verifier: verifier, ...fields } = form;
  assert.deepEqual(fields, { grant_type: 'authorization_code', code: 'c', redirect_uri: 'app:/callback', client_id: 'app' });
  assert(verifier.length >= 43 && challenge === createHash('sha256').update(verifier).digest('base64url'));
  assert(state !== second.state && nonce !== second.nonce && challenge !== second.code_challenge, 'a second sign-in used the same secrets');
  // Lexus spends a code or a refresh token on receiving it, so the client waits long for the reply
  assert.deepEqual([request.method, request.headers, request.timeout], ['POST', { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, 60_000]);
  assert.equal(request.renews, undefined, 'a session that was not checked yet went into the Keychain');
  assert.deepEqual(provider.client.session(provider.store), { signedIn: true, expiresAt: NOW + 3_600_000, ended: '' });
  assert.deepEqual(provider.events[0], { type: 'signed-in', token: print('refresh-1') });
  assert.equal(provider.client.claims(provider.store).sub, 'user-1');
});

test('only the address of this sign-in, with one code, finishes it', async () => {
  const elsewhere = ['invalid_response', 'Sign-in failed: the provider did not send the person back to the app.'];
  const otherState = ['state_mismatch', 'Sign-in failed: the reply was for another sign-in.'], otherIssuer = ['issuer_mismatch', 'Sign-in failed: the reply came from another server.'];
  const malformed = ['invalid_response', 'Sign-in failed: the reply was malformed.'], noCode = ['invalid_response', 'Sign-in failed: the reply had no code.'];
  for (const [back, [code, error]] of [
    ['APP:/callback?code=c&state=STATE', ['', '']],
    ['app:/callback?code=c&state=STATE&iss=https://id.example', ['', '']],
    ['', elsewhere],
    ['other:/callback?code=c&state=STATE', elsewhere],
    ['app:/other?code=c&state=STATE', elsewhere],
    ['app:/callback?code=c&state=STATE ', elsewhere],
    ['app:/callback?code=c\u0007&state=STATE', elsewhere],
    ['app:/callback?code=c', otherState],
    ['app:/callback?code=c&state=other', otherState],
    ['app:/callback?code=c&state=STATE&state=STATE', otherState],
    ['app:/callback?code=c&state=STATE&iss=https://other.example', otherIssuer],
    ['app:/callback?code=c&state=STATE&iss=https://id.example&iss=https://id.example', otherIssuer],
    ['app:/callback?error=access_denied&state=STATE', ['access_denied', 'Sign-in was declined.']],
    ['app:/callback?error=server_error&state=STATE', ['server_error', 'Sign-in failed (server_error).']],
    ['app:/callback?error=access_denied&error=server_error&state=STATE', malformed],
    ['app:/callback?error=access_denied&code=c&state=STATE', malformed],
    ['app:/callback?state=STATE', noCode],
    ['app:/callback?code=&state=STATE', noCode],
    ['app:/callback?code=c&code=d&state=STATE', noCode],
  ] as [string, string[]][]) {
    const provider = new Provider(), result = await provider.signIn(back);
    assert.deepEqual([result.ok, result.code, result.error], [code === '', code, error], back);
    assert.equal(provider.exchanges, code ? 0 : 1, `${back} was exchanged`);
    assert.equal(provider.items.size, code ? 0 : 1);
  }
});

test('an authorization that fails says what the app made of it', async () => {
  const provider = new Provider();
  const fail = (e: Error): Promise<OAuthResult> => provider.client.signIn(provider.store, async () => { throw e; });
  assert.deepEqual(await fail(new OAuthError('server', 'Lexus is down', 503)), { ok: false, code: 'server', error: 'Lexus is down', status: 503 });
  assert.deepEqual(await fail(new TypeError('offline')), { ok: false, code: 'network', error: 'Sign-in could not finish. Try again.', status: 0 });
});

test('a sign-in takes only an ID token that is for this app and this sign-in', async () => {
  const claims = (change: Json): Json => ({ id_token: jwt({ ...CLAIMS, nonce: 'NONCE', ...change }) });
  const seconds = NOW / 1000;
  for (const [fields, why] of [
    [claims({ aud: ['app'], azp: 'app' }), ''],
    // The clocks of two servers can differ by a few minutes
    [claims({ exp: seconds - 299 }), ''],
    [claims({ exp: seconds - 301 }), 'has expired'],
    [{ id_token: undefined }, 'sent no ID token'],
    [{ id_token: 'e30' }, 'is unreadable'],
    [{ id_token: 'e30.*.sig' }, 'is unreadable'],
    [{ id_token: `e30.${Buffer.from('[1]').toString('base64url')}.sig` }, 'is unreadable'],
    [claims({ iss: undefined }), 'lacks a required claim'],
    [claims({ sub: 1 }), 'lacks a required claim'],
    [claims({ aud: undefined }), 'lacks a required claim'],
    [claims({ aud: ['app', 1] }), 'lacks a required claim'],
    [claims({ exp: 'soon' }), 'lacks a required claim'],
    [claims({ iat: undefined }), 'lacks a required claim'],
    [claims({ iss: 'https://other.example' }), 'from another issuer'],
    [claims({ aud: 'other' }), 'for another app'],
    [claims({ aud: ['app', 'other'] }), 'an audience the app does not trust'],
    [claims({ azp: 'other' }), 'for another app'],
    [claims({ nonce: undefined }), 'for another sign-in'],
    [claims({ nonce: 'other' }), 'for another sign-in'],
  ] as const) {
    const provider = new Provider();
    provider.token = () => {
      const token = (fields as Json).id_token as string | undefined;
      const part = token?.split('.')[1] ?? '', text = Buffer.from(part, 'base64url').toString();
      return provider.tokens({}, { id_token: text.includes('NONCE') ? jwt(JSON.parse(text.replace('NONCE', provider.nonce))) : token });
    };
    const { ok, code, error } = await provider.signIn();
    assert.deepEqual([ok, code], [why === '', why && 'invalid_response'], JSON.stringify(fields));
    assert(error.includes(why), `${error} (${why})`);
    assert.equal(provider.items.size, ok ? 1 : 0);
  }
  // A reply without a date gives no time to check the token's by
  const undated = new Provider();
  undated.token = () => undated.tokens({ exp: seconds - 9000 }, {}, {});
  assert.equal((await undated.signIn()).ok, true);
  assert.equal(undated.client.session(undated.store).expiresAt, 0);
});

test('a sign-in takes only a bearer token', async () => {
  for (const [fields, why] of [
    [{ token_type: 'bearer' }, ''], [{ access_token: undefined }, 'no access token'], [{ access_token: '' }, 'no access token'], [{ access_token: 5 }, 'no access token'],
    [{ token_type: undefined }, 'no token type'], [{ token_type: '' }, 'no token type'], [{ token_type: 'mac' }, 'token type mac is not Bearer'],
  ] as const) {
    const provider = new Provider();
    provider.token = () => provider.tokens({}, fields);
    const { ok, error } = await provider.signIn();
    assert.deepEqual([ok, error], [why === '', why && `Sign-in failed: ${why}.`]);
  }
});

test('a refused code is worded by whose failure it is', async () => {
  for (const [status, body, code, error] of [
    [400, { error: 'invalid_grant' }, 'invalid_grant', 'The provider refused (invalid_grant).'],
    [400, { error: 'temporarily_unavailable' }, 'temporarily_unavailable', 'The provider answered 400. Try again later.'],
    ...['invalid_client', 'unauthorized_client', 'unsupported_grant_type', 'invalid_scope', 'invalid_request'].map(error =>
      [401, { error }, error, `The app's sign-in settings were refused (${error}).`] as const),
    [400, { error: 5 }, 'invalid_response', 'The provider\'s reply was unreadable.'],
    [429, { error: 'invalid_grant' }, 'server', 'The provider answered 429. Try again later.'],
    [503, '<html>', 'server', 'The provider answered 503. Try again later.'],
    [403, '<html>Forbidden</html>', 'invalid_response', 'The provider\'s reply was unreadable.'],
    [200, [1], 'invalid_response', 'The provider\'s reply was unreadable.'],
  ] as const) {
    const provider = new Provider();
    provider.token = () => reply(status, body);
    assert.deepEqual(await provider.signIn(), { ok: false, code, error, status: status >= 400 ? status : 0 });
  }
});

test('the access token lasts as long as the provider says, by its own clock', async () => {
  for (const [lifetime, seconds] of [[60, 60], ['60', 60], [0, 0], ['soon', null], [-1, null], [1.5, null], [undefined, null]] as const) {
    const provider = new Provider();
    provider.token = () => provider.tokens({}, { expires_in: lifetime });
    await provider.signIn();
    assert.equal(provider.client.session(provider.store).expiresAt, seconds === null ? 0 : NOW + seconds * 1000, String(lifetime));
  }
});

// --- Renewing

test('a refused access token is renewed once, and the request sent again', async () => {
  const provider = await signedIn();
  provider.api = token => (token === 'Bearer access-1' ? reply(403, '') : reply(200, 'the car'));
  assert.equal((await provider.read()).body, 'the car');
  const { form, request } = provider.requests.at(-2)!;
  assert.deepEqual(form, { grant_type: 'refresh_token', refresh_token: 'refresh-1', scope: 'openid cars', client_id: 'app' });
  // The host keeps the refresh token of the reply in this item, whatever becomes of the script
  assert.deepEqual([request.timeout, request.renews], [60_000, 'session']);
  // A redirect is the API's answer, and the token goes nowhere else
  const again = provider.requests.at(-1)!.request;
  assert.deepEqual([again.headers, again.redirect], [{ VIN: 'VIN1', Authorization: 'Bearer access-2' }, 'manual']);
  assert.deepEqual(provider.events.at(-1), { type: 'refreshed', sent: print('refresh-1'), got: print('refresh-2'), expiresIn: 3600 });
  await provider.read();
  assert.equal(provider.exchanges, 2);
  // Any other status is the reader's to judge
  provider.api = () => reply(500, '');
  assert.equal((await provider.read()).status, 500);
  assert.equal(provider.exchanges, 2);
});

test('a renewal keeps what its reply leaves out', async () => {
  const provider = await signedIn(), { idToken, first } = provider.kept;
  provider.api = token => (token === 'Bearer access-1' ? reply(401, '') : reply(200, ''));
  provider.token = () => provider.tokens({}, { refresh_token: undefined, id_token: undefined, expires_in: undefined, scope: 'openid' });
  await provider.read();
  assert.deepEqual([provider.kept.refreshToken, provider.kept.idToken, provider.kept.first, provider.kept.expiresAt], ['refresh-1', idToken, first, 0]);
  assert.deepEqual(provider.events.at(-1), { type: 'refreshed', sent: print('refresh-1'), got: print('refresh-1'), expiresIn: 0 });
  provider.token = () => provider.tokens({}, { refresh_token: '' });
  provider.api = token => (token === 'Bearer access-2' ? reply(401, '') : reply(200, ''));
  await provider.read();
  assert.equal(provider.kept.refreshToken, 'refresh-1', 'an empty token replaced the one that works');
  // The scope that the provider granted is the one to ask for from now on
  provider.api = token => (token === 'Bearer access-4' ? reply(200, '') : reply(401, ''));
  await provider.read();
  assert.equal(provider.requests.at(-2)!.form.scope, 'openid');
});

test('a renewed ID token has to name the same account and sign-in', async () => {
  for (const [claims, isSame] of [
    [{ nonce: undefined }, true], [{}, true], [{ sub: 'user-2' }, false], [{ nonce: 'other' }, false], [{ azp: 'app' }, false], [{ iss: 'https://other.example' }, false],
  ] as const) {
    const provider = await signedIn();
    provider.api = token => (token === 'Bearer access-1' ? reply(401, '') : reply(200, ''));
    provider.token = () => provider.tokens(claims);
    if (isSame) {
      assert.equal((await provider.read()).status, 200, JSON.stringify(claims));
      continue;
    }
    const e = await failed(provider);
    assert.deepEqual([e.code, e.signedOut], ['invalid_response', true], JSON.stringify(claims));
    const session = provider.client.session(provider.store);
    assert.deepEqual(session, { signedIn: false, expiresAt: 0, ended: e.message });
    assert.match(e.message, /^The session cannot continue: .* Sign in again\.$/);
    assert.equal(provider.events.at(-1)!.type, 'ended');
    // The next read has nothing to send, and says the same
    const count = provider.requests.length, next = await failed(provider);
    assert.deepEqual([next.code, next.message, next.signedOut, provider.requests.length], ['signed_out', e.message, true, count]);
  }
});

test('a session that an earlier build kept goes on', async () => {
  const provider = await signedIn(), { first, scopes, ...earlier } = provider.kept;
  assert.deepEqual(scopes, ['openid', 'cars']);
  provider.api = token => (token === 'Bearer access-1' ? reply(401, '') : reply(200, ''));
  // It named neither its scopes nor the claims of its first ID token, which its ID token still has
  provider.items.set('session', JSON.stringify(earlier));
  assert.equal((await provider.read()).status, 200);
  assert.equal(provider.requests.at(-2)!.form.scope, 'openid cars');
  provider.items.set('session', JSON.stringify(earlier));
  provider.token = () => provider.tokens({ sub: 'user-2' });
  assert.equal((await failed(provider)).signedOut, true);
  assert.equal((first as Json).sub, 'user-1');
});

test('only an answer that asks for a new sign-in ends the session', async () => {
  const codes = ['invalid_grant', 'interaction_required', 'login_required', 'account_selection_required', 'consent_required'];
  for (const [status, body, code, ends] of [
    ...codes.map(error => [400, { error }, error, true] as const),
    [400, { error: 'invalid_request' }, 'invalid_request', false],
    [403, '<html>', 'invalid_response', false],
    [429, { error: 'invalid_grant' }, 'server', false],
    [500, '', 'server', false],
    // A reply that was cut off is as good as none
    [200, '{"access_token": "acc', 'network', false],
  ] as const) {
    const provider = await signedIn();
    provider.api = () => reply(401, '');
    provider.token = () => reply(status, body);
    const e = await failed(provider);
    assert.deepEqual([e.code, e.status, e.signedOut], [code, status, ends]);
    assert.equal(provider.client.session(provider.store).signedIn, !ends, code);
    assert.deepEqual(provider.events.at(-1), { type: ends ? 'ended' : 'refresh-failed', sent: print('refresh-1'), status: status < 400 ? 0 : status, code });
  }
  const offline = await signedIn();
  offline.api = () => reply(401, '');
  offline.token = () => { throw new TypeError('offline'); };
  const e = await failed(offline);
  assert.deepEqual([e.code, e.message, e.status], ['network', 'https://id.example did not answer.', 0]);
  assert.equal(offline.kept.refreshToken, 'refresh-1');
});

test('an unusable renewal still keeps the refresh token that came with it', async () => {
  for (const [rotated, kept] of [['refresh-new', 'refresh-new'], ['', 'refresh-1'], [5, 'refresh-1']] as const) {
    const provider = await signedIn();
    provider.api = () => reply(401, '');
    provider.token = () => provider.tokens({}, { access_token: undefined, refresh_token: rotated });
    const e = await failed(provider);
    assert.deepEqual([e.code, e.signedOut, provider.kept.refreshToken, provider.kept.accessToken], ['invalid_response', false, kept, 'access-1']);
  }
});

test('a session without a refresh token ends when its access token does', async () => {
  const provider = new Provider();
  provider.token = () => provider.tokens({}, { refresh_token: undefined });
  await provider.signIn();
  assert.deepEqual(provider.events, [{ type: 'signed-in', token: '' }]);
  provider.api = () => reply(401, '');
  const e = await failed(provider);
  assert.deepEqual([e.code, e.message, e.status, e.signedOut], ['invalid_grant', 'The session has expired. Sign in again.', 0, true]);
  assert.equal(provider.exchanges, 1);
});

test('a token that is refused as it is issued is not renewed again before it expires', async () => {
  for (const [lifetime, wait] of [[600, 600_000], [undefined, 60_000]] as const) {
    const provider = await signedIn();
    let at = NOW;
    provider.api = () => reply(403, '', dated(at));
    provider.token = () => provider.tokens({}, { expires_in: lifetime });
    assert.equal((await provider.read()).status, 403);
    assert.deepEqual([provider.exchanges, provider.events.at(-1)], [2, { type: 'refused', status: 403, url: API }]);
    at = NOW + wait - 1000;
    await provider.read();
    assert.equal(provider.exchanges, 2, 'a read of an API that refuses spent a refresh token');
    at = NOW + wait;
    await provider.read();
    assert.equal(provider.exchanges, 3);
    // Without a date there is no telling, and a launch has nothing to go by
    provider.api = () => reply(403, '');
    await provider.read();
    assert.equal(provider.exchanges, 4);
    provider.api = () => reply(403, '', dated(at));
    provider.retries = { refused: [], revocations: [] };
    await provider.read();
    assert.equal(provider.exchanges, 5);
  }
});

// --- Signing out

test('a sign-out revokes the token that would last the longest', async () => {
  const provider = await signedIn();
  await provider.client.signOut(provider.store);
  assert.deepEqual(provider.requests.at(-1)!.form, { token: 'refresh-1', token_type_hint: 'refresh_token', client_id: 'app' });
  assert.deepEqual([provider.items.size, provider.events.at(-1), provider.retries.revocations], [0, { type: 'signed-out' }, []]);
  assert.deepEqual([provider.client.session(provider.store).signedIn, provider.client.claims(provider.store)], [false, {}]);
  provider.token = () => provider.tokens({}, { refresh_token: undefined });
  await provider.signIn();
  await provider.client.signOut(provider.store);
  assert.deepEqual(provider.requests.at(-1)!.form, { token: 'access-2', token_type_hint: 'access_token', client_id: 'app' });
});

test('a revocation that the provider does not hear waits for the next sign-out', async () => {
  const offline = (): Reply => { throw new TypeError('offline'); };
  for (const [revocation, isHeard] of [[offline, false], [() => reply(500, ''), false], [() => reply(429, ''), false], [() => reply(400, ''), true]] as const) {
    const provider = await signedIn();
    provider.revocation = revocation;
    await provider.client.signOut(provider.store);
    await provider.signIn();
    await provider.client.signOut(provider.store);
    provider.revocation = () => reply(200, '');
    provider.requests.length = provider.events.length = 0;
    // Nobody is signed in, which leaves only what is owed: the newest first
    await provider.client.signOut(provider.store);
    assert.deepEqual(provider.requests.map(({ form }) => form.token), isHeard ? [] : ['refresh-2', 'refresh-1']);
    assert.deepEqual([provider.retries.revocations, provider.events], [[], []]);
  }
});

test('the revocations that wait take only so much room, and the oldest go first', async () => {
  const provider = new Provider();
  provider.revocation = () => reply(503, '');
  let count = 0;
  provider.token = () => provider.tokens({}, { refresh_token: `${count++}`.padEnd(10_000, '.') });
  for (let i = 0; i < 5; i++) {
    await provider.signIn();
    await provider.client.signOut(provider.store);
  }
  const [[key, owed]] = provider.retries.revocations;
  assert.deepEqual([key, owed.map(({ refreshToken }) => refreshToken?.[0])], ['session', ['2', '3', '4']]);
});

test('an event names a token by the start of its hash, zeros and all', async () => {
  const provider = new Provider();
  provider.token = () => provider.tokens({}, { refresh_token: 'refresh-9' });
  await provider.signIn();
  assert.deepEqual([provider.events, print('refresh-9').match(/^(..)*0/) !== null], [[{ type: 'signed-in', token: print('refresh-9') }], true]);
});

test('a damaged Keychain item reads as signed out', async () => {
  const provider = new Provider();
  for (const item of ['', '{', 'null', '[]', '"text"', '{}']) {
    provider.items.set('session', item);
    assert.deepEqual(provider.client.session(provider.store), { signedIn: false, expiresAt: 0, ended: '' });
    const e = await failed(provider);
    assert.deepEqual([e.message, e.signedOut], ['Not signed in.', true]);
  }
  await provider.signIn();
  provider.items.set('session', JSON.stringify({ ...provider.kept, idToken: jwt({ name: 'José' }) }));
  assert.equal(provider.client.claims(provider.store).name, 'José');
});
