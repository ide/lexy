// Signing in: the steps of Lexus's tree, the token that it ends with, and what each failure is to the screens
import { test } from 'bun:test';
import assert from 'node:assert/strict';

import type { Result } from '../../lexy/app.contract.d.ts';
import type { Json } from '../../lexy/wire';
import { Phone, redirect, reply, type Answer, type Sent } from './support';

type Step = Result<'authStart'>;

/** A step of the tree that asks for one thing */
function step(type: string, output: Json[] = []): Json {
  return { authId: 'flow', callbacks: [{ type, output, input: [{ name: 'IDToken1', value: '' }] }] };
}

const prompt = (value: string): Json => ({ name: 'prompt', value });
const answered = (request: Sent): unknown => JSON.parse(request.body!).callbacks?.[0].input[0].value;
/** Has the tree ask for one thing, and answers what the screen is given for it */
const shown = (phone: Phone, body: unknown, status = 200): Promise<Step> => {
  phone.lexus.tree = () => reply(status, body);
  return phone.ask('authStart', 1, '');
};

test('each answer goes back in its step, to the server that asked', async () => {
  const phone = new Phone();
  phone.lexus.tree = request => {
    if (!JSON.parse(request.body!).callbacks) {
      return reply(200, step('NameCallback', [prompt('User Name')]), { 'set-cookie': 'route=one; Path=/; HttpOnly, id=a=b; Expires=Wed, 23 Dec 2026 08:00:00 GMT' });
    }
    return reply(200, step('PasswordCallback'), { 'set-cookie': 'route=two' });
  };
  const started = await phone.ask('authStart', 1, '');
  assert.deepEqual([started.ok, started.attempt, started.types, started.prompts], [true, 1, ['NameCallback'], ['User Name']]);
  const named = await phone.ask('authAnswer', 1, '', started.raw, 'NameCallback', 'driver@example.com');
  await phone.ask('authAnswer', 1, '', named.raw, 'PasswordCallback', 'secret');
  assert.deepEqual(phone.sent.map(answered), [undefined, 'driver@example.com', 'secret']);
  const { Cookie: _cookie, ...headers } = phone.sent[1].headers;
  assert.deepEqual([phone.sent[1].method, headers], ['POST', {
    Accept: 'application/json', 'Accept-API-Version': 'resource=2.0, protocol=1.0', 'Accept-Language': 'en-US', 'Content-Type': 'application/json',
  }]);
  assert.equal(JSON.parse(phone.sent[1].body!).authId, 'flow');
  // The load balancer finds the server that holds the sign-in by its cookies
  assert.deepEqual(phone.sent.map(({ headers }) => headers.Cookie), [undefined, 'route=one; id=a=b', 'route=two; id=a=b']);
  await phone.ask('authStart', 2, '');
  assert.equal(phone.sent.at(-1)!.headers.Cookie, undefined, 'a new sign-in went to the old server');
});

test('an answer goes into the first input of the first step that asks for it, and changes nothing else', async () => {
  const phone = new Phone(), input = (name: string): Json => ({ name, value: '' });
  const callbacks = [
    { type: 'TextOutputCallback', output: [prompt('Welcome')] }, { type: 'NameCallback', input: [input('a'), input('b')] }, { type: 'NameCallback', input: [input('c')] },
  ];
  const asked = await shown(phone, { authId: 'flow', stage: 'One', callbacks });
  assert.deepEqual([asked.types, asked.prompts], [['TextOutputCallback', 'NameCallback', 'NameCallback'], ['Welcome']]);
  await phone.ask('authAnswer', 1, '', asked.raw, 'NameCallback', 'driver');
  const [welcome, name, other] = callbacks;
  assert.deepEqual(JSON.parse(phone.sent.at(-1)!.body!), { authId: 'flow', stage: 'One', callbacks: [welcome, { ...name, input: [{ name: 'a', value: 'driver' }, input('b')] }, other] });
});

test('a choice is answered by its place in the list', async () => {
  const phone = new Phone();
  const asked = await shown(phone, step('ChoiceCallback', [prompt('Where should we send your verification code?'), { name: 'choices', value: ['Email', 'SMS'] }]));
  assert.deepEqual([asked.choices, asked.asksCode], [['Email', 'SMS'], false], 'it asks where to send the code, not for the code');
  await phone.ask('authChoose', 1, '', asked.raw, 1);
  assert.equal(answered(phone.sent.at(-1)!), 1);
  phone.sent.length = 0;
  for (const index of [-1, 2, 0.5]) {
    const { ok, status, error } = await phone.ask('authChoose', 1, '', asked.raw, index);
    assert.deepEqual([ok, status, error], [false, 200, 'The verification method is no longer available']);
  }
  assert.equal(phone.sent.length, 0);
});

test('a code is told from a password by the words that ask for it', async () => {
  const phone = new Phone();
  for (const [type, words, asksCode] of [
    ['TextInputCallback', 'One Time Password', true], ['TextInputCallback', 'one-time password', true], ['PasswordCallback', 'Enter OTP', true],
    ['TextInputCallback', 'Enter the verification code we sent you.', true], ['PasswordCallback', 'Password', false], ['TextInputCallback', 'Laptop name', false],
    ['NameCallback', 'verification code', false],
  ] as const) {
    assert.equal((await shown(phone, step(type, [prompt(words)]))).asksCode, asksCode, `${type}: ${words}`);
  }
});

test('Lexus words an unknown account as a message alone', async () => {
  const { ok, types, prompts, error } = await shown(new Phone(), { message: 'Login failure', callbacks: [{ type: 'TextOutputCallback', output: [{ name: 'message', value: 'No account' }] }] });
  assert.deepEqual([ok, types, prompts, error], [true, ['TextOutputCallback'], ['No account'], 'Login failure']);
});

test('a step that Lexy cannot answer is a reply it cannot use', async () => {
  const phone = new Phone();
  for (const body of [
    '{', {}, [], { callbacks: [] }, { callbacks: [{ type: 'UnknownCallback', input: [{ name: 'a' }] }] }, { callbacks: [{ type: 'NameCallback', input: [{}] }] },
    step('ChoiceCallback', [{ name: 'choices', value: ['Email', ''] }]), step('ChoiceCallback', [{ name: 'choices', value: [5] }]),
  ]) {
    const { error, ...failed } = await shown(phone, body);
    assert.deepEqual(failed, { ok: false, status: 200, attempt: 1, raw: '', done: false, types: [], prompts: [], asksCode: false, choices: [] }, JSON.stringify(body));
    assert.match(error, /^Lexus returned (no supported sign-in step|an unreadable verification method)$/);
  }
  phone.sent.length = 0;
  for (const raw of ['{', '[]', '{}', JSON.stringify(step('NameCallback')), JSON.stringify({ callbacks: [{ type: 'PasswordCallback', input: [{}] }] })]) {
    const { ok, attempt, status, error } = await phone.ask('authAnswer', 2, '', raw, 'PasswordCallback', 'secret');
    assert.deepEqual([ok, attempt, status], [false, 2, 200], raw);
    assert.equal(error, raw.startsWith('{"') || raw === '{}' ? 'Lexus did not ask for this sign-in answer' : 'The sign-in step is no longer readable');
  }
  assert.equal(phone.sent.length, 0, 'an answer that fits no step was sent');
});

test('a step that fails says how: Lexus\'s status and words, or no reply', async () => {
  const phone = new Phone();
  for (const [status, body, error] of [
    [401, { message: 'Login failure' }, 'Login failure'], [429, { error_description: 'Slow down' }, 'Slow down'], [503, { error: 'unavailable' }, 'unavailable'], [500, '<html>', ''],
  ] as const) {
    const failed = await shown(phone, body, status);
    assert.deepEqual([failed.ok, failed.status, failed.error], [false, status, error]);
  }
  phone.lexus.tree = () => 'no reply';
  assert.equal((await phone.ask('authStart', 1, '')).status, 0);
});

test('the token that ends the tree authorizes the app, and stays out of Contract', async () => {
  const phone = new Phone(), { ok, done, raw } = await phone.ask('authStart', 1, '');
  assert.deepEqual([ok, done, raw], [true, true, '']);
  assert.deepEqual(await phone.ask('authFinish', 1, '', phone.now), { attempt: 1, ok: true, status: 200, error: '' });
  const [, authorization, exchange] = phone.sent;
  assert.deepEqual([authorization.method, authorization.redirect, authorization.headers], ['POST', 'manual', {
    Accept: 'application/x-www-form-urlencoded', 'Content-Type': 'application/x-www-form-urlencoded', iPlanetDirectoryPro: 'sso-token',
  }]);
  const { state, nonce, code_challenge: challenge, ...form } = phone.lexus.forms[0];
  assert.deepEqual(form, {
    response_type: 'code', client_id: 'oneappsdkclient', redirect_uri: 'com.toyota.oneapp:/oauth2Callback', scope: 'openid profile write',
    code_challenge_method: 'S256', csrf: 'sso-token', decision: 'allow',
  });
  assert(state && nonce && challenge);
  assert.deepEqual([exchange.timeout, phone.lexus.forms[1].grant_type], [60_000, 'authorization_code']);
  assert.equal((await phone.ask('session', phone.now)).signedIn, true);
  assert.equal(phone.keychain.size, 1);
});

test('a token is for one exchange of its own attempt', async () => {
  const phone = new Phone();
  await phone.ask('authStart', 5, '');
  const unreadable = { ok: false, status: 200, error: 'The sign-in step is no longer readable' };
  assert.deepEqual(await phone.ask('authFinish', 4, '', phone.now), { attempt: 4, ...unreadable });
  assert.equal((await phone.ask('authFinish', 5, '', phone.now)).ok, true);
  assert.deepEqual(await phone.ask('authFinish', 5, '', phone.now), { attempt: 5, ...unreadable });
  await phone.ask('authStart', 6, '');
  phone.lexus.tree = () => reply(200, step('NameCallback'));
  await phone.ask('authStart', 7, '');
  assert.equal((await phone.ask('authFinish', 6, '', phone.now)).ok, false, 'a new sign-in kept the token of the last one');
  phone.lexus.tree = () => reply(200, { tokenId: 'sso-token' });
  await phone.ask('authStart', 8, '');
  await phone.ask('signOut', phone.now);
  assert.equal((await phone.ask('authFinish', 8, '', phone.now)).ok, false, 'a sign-out kept it');
  assert.equal(phone.lexus.forms.length, 2);
});

test('an exchange that fails says how, and keeps the session that there is', async () => {
  const phone = new Phone();
  await phone.signIn();
  const kept = phone.keychain.get('lexy.lexus');
  const finish = async (authorization?: Answer, token?: Answer): Promise<[number, string]> => {
    phone.lexus.authorization = authorization;
    phone.lexus.tokens.splice(0, 1, ...(token ? [token] : []));
    const { ok, status, error } = await phone.signIn(2);
    assert.equal(ok, false);
    assert.equal(phone.keychain.get('lexy.lexus'), kept);
    return [status, error];
  };
  assert.deepEqual(await finish(redirect('com.toyota.oneapp:/oauth2Callback', { state: 'other' })), [200, 'Sign-in failed: the reply was for another sign-in.']);
  assert.deepEqual(await finish(reply(302, '')), [200, 'Sign-in failed: the provider did not send the person back to the app.']);
  assert.deepEqual(await finish(reply(200, 'a page')), [200, 'Lexus authorization failed (200)']);
  assert.deepEqual(await finish(reply(401, { message: 'Session expired' })), [401, 'Session expired']);
  assert.deepEqual(await finish(reply(429, '')), [429, 'Lexus authorization failed (429)']);
  assert.deepEqual(await finish(reply(503, '')), [503, 'Lexus authorization failed (503)']);
  assert.equal((await finish('no reply'))[0], 0);
  assert.equal((await finish(undefined, reply(400, { error: 'invalid_grant' })))[0], 400);
  assert.equal((await finish(undefined, 'no reply'))[0], 0);
  assert.deepEqual(await finish(undefined, phone.lexus.issue({}, { id_token: undefined })), [200, 'Sign-in failed: the provider sent no ID token.']);
});

test('a Login Flow preview walks each way through the screens and keeps nothing', async () => {
  const phone = new Phone();
  await phone.signIn();
  const traces = (): unknown => [phone.rows('SELECT id FROM diag_trace'), phone.rows('SELECT endpoint, at FROM api_snapshots'), phone.rows('SELECT id FROM report_outbox')];
  const kept = [...phone.keychain], events = (await phone.log()).length, before = traces(), waits: unknown[] = [];
  phone.sent.length = 0;
  phone.native = async ({ ms }) => {
    waits.push(ms);
    return {};
  };
  const walks: Record<string, [string, string | number][]> = {
    'success-multi': [['NameCallback', 'a'], ['PasswordCallback', 'b'], ['ChoiceCallback', 0], ['TextInputCallback', '123456']],
    'success-single': [['NameCallback', 'a'], ['PasswordCallback', 'b'], ['TextInputCallback', '123456']],
    'wrong-password': [['NameCallback', 'a'], ['PasswordCallback', 'b']],
    'wrong-code': [['NameCallback', 'a'], ['PasswordCallback', 'b'], ['TextInputCallback', '123456']],
    'network-error': [],
  };
  for (const [scenario, answers] of Object.entries(walks)) {
    let at = await phone.ask('authStart', 9, scenario);
    if (scenario === 'wrong-code') {
      // It walks through the choice as well
      answers.splice(2, 0, ['ChoiceCallback', 1]);
    }
    for (const [type, value] of answers) {
      assert(at.ok, scenario);
      at = typeof value === 'number' ? await phone.ask('authChoose', 9, scenario, at.raw, value) : await phone.ask('authAnswer', 9, scenario, at.raw, type, value);
    }
    const isSuccess = scenario.startsWith('success');
    assert.deepEqual([at.done, at.status], [isSuccess, isSuccess ? 200 : scenario === 'network-error' ? 0 : 401], scenario);
    assert.equal((await phone.ask('authFinish', 9, scenario, phone.now)).ok, isSuccess);
  }
  assert.deepEqual([phone.sent, [...phone.keychain], traces()], [[], kept, before]);
  assert.equal((await phone.log()).length, events);
  // Each step takes long enough to show that it is under way
  assert.deepEqual([...new Set(waits)], [350]);
});

test('a session that the Keychain refuses fails the sign-in', async () => {
  const phone = new Phone();
  phone.locked = 'The Keychain is locked.';
  await assert.rejects(phone.signIn(), /The Keychain is locked\./);
  phone.locked = '';
  assert.equal((await phone.ask('session', phone.now)).signedIn, false);
  assert.equal((await phone.signIn()).ok, true);
});
