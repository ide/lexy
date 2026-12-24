// Signing in and out. Lexus signs people in through a tree of steps, which Lexy's own screens answer: Contract reads each
// step and says what to fill in, and the tree ends in a token that authorizes the app.
import type { Result } from './app.contract.d.ts';
import { remember } from './database';
import { host } from './host';
import { failure, HttpError, isDemo, lexusText, provider, readJson, signInWith, AUTHENTICATE_URL, AUTHORIZE_URL, TOKEN_URL } from './lexus';
import { OAuthError } from './oauth';
import { forgetVehicles } from './readings';
import { recordCall, reportProblem, traced, type Call, type Trace } from './reports';
import { logMissingSession, logSession } from './session-log';
import { saw, turn } from './turn';
import { list, parse, record, text, type Json } from './wire';

type Step = Result<'authStart'>;

const NO_TOKEN = { attempt: -1, token: '' };

export function startSignIn(attempt: number, preview: string): Promise<Step> {
  turn.cookies = [];
  turn.sso = NO_TOKEN;
  return answerStep(attempt, preview, '{}', 'start');
}

/** Posts a step back, with `value` in the first input of its first callback of `type` */
export async function answerStep(attempt: number, preview: string, raw: string, type: string, value: string | number = ''): Promise<Step> {
  const { send, isLive } = signInWith(preview);
  const call: Call = {
    endpoint: 'auth', url: AUTHENTICATE_URL, method: 'POST', at: turn.latestAt || Date.now(), failed: `step=${type}`, category: 'sign-in',
    // A 401 is the person's mistake
    isUnexpected: status => status === 200 || status >= 500 || [400, 403, 404, 429].includes(status),
  };
  const post = async (trace: Trace): Promise<Step> => {
    const reply = await send(AUTHENTICATE_URL, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Accept-API-Version': 'resource=2.0, protocol=1.0', 'Accept-Language': 'en-US', 'Content-Type': 'application/json' },
      body: type === 'start' ? raw : filled(raw, type, value),
    });
    const node = trace.body = readJson(reply), step = decodeStep(attempt, node);
    trace.detail = `step=${type} types=${step.types.join(',')}`;
    return step;
  };
  try {
    return await (isLive ? traced(call, post) : post({ detail: '' }));
  } catch (e) {
    return { ...failure(e), attempt, raw: '', done: false, types: [], prompts: [], asksCode: false, choices: [] };
  }
}

function filled(raw: string, type: string, value: string | number): string {
  const node = parse(raw);
  if (node !== record(node)) {
    throw new HttpError(200, 'The sign-in step is no longer readable');
  }
  const step = record(node), callbacks = list(step.callbacks).map(record);
  const at = callbacks.findIndex(callback => callback.type === type && hasInput(callback));
  if (at < 0) {
    throw new HttpError(200, 'Lexus did not ask for this sign-in answer');
  }
  if (type === 'ChoiceCallback' && (!Number.isInteger(value) || Number(value) < 0 || Number(value) >= choicesOf(list(callbacks.at(at)?.output)).length)) {
    throw new HttpError(200, 'The verification method is no longer available');
  }
  return JSON.stringify({
    ...step,
    callbacks: callbacks.map((callback, i) => (i !== at ? callback : {
      ...callback, input: list(callback.input).map((input, j) => (j === 0 ? { ...record(input), value } : input)),
    })),
  });
}

// Decode a step for Contract to classify, with the step itself in `raw` for its answer
function decodeStep(attempt: number, node: Json): Step {
  const callbacks = list(node.callbacks).map(record), types = callbacks.map(callback => text(callback.type)), token = text(node.tokenId);
  const canAnswer = callbacks.some(callback => ['NameCallback', 'PasswordCallback', 'TextInputCallback', 'ChoiceCallback'].includes(text(callback.type)) && hasInput(callback));
  // Lexus answers an unknown account with a message alone
  const isMessage = types.length > 0 && types.every(type => type === 'TextOutputCallback');
  if (!token && !canAnswer && !isMessage) {
    throw new HttpError(200, 'Lexus returned no supported sign-in step');
  }
  const outputs = callbacks.flatMap(callback => list(callback.output)).map(record);
  const prompts = outputs.filter(output => output.name === 'prompt' || output.name === 'message').map(output => text(output.value));
  const choices = choicesOf(outputs);
  if (!choices.every(choice => typeof choice === 'string' && choice.trim() !== '')) {
    throw new HttpError(200, 'Lexus returned an unreadable verification method');
  }
  if (token) {
    turn.sso = { attempt, token };
  }
  return {
    attempt,
    ok: true,
    status: 200,
    error: text(node.message),
    // The last step holds the token, which signs in as the person, so Contract hears only that the tree is done
    raw: token ? '' : JSON.stringify(node),
    done: token !== '',
    types,
    prompts,
    asksCode: types.some(type => type === 'PasswordCallback' || type === 'TextInputCallback') && /\botp\b|one[ -]?time password|verification code/i.test(prompts.join(' ')),
    choices: choices.map(text),
  };
}

const hasInput = (callback: Json): boolean => text(record(list(callback.input)[0]).name) !== '';
const choicesOf = (outputs: unknown[]): unknown[] => list(outputs.map(record).find(output => output.name === 'choices')?.value);

/** Exchanges the finished tree's token for a session. A Login Flow preview exchanges one too, but keeps and logs nothing. */
export async function finishSignIn(attempt: number, preview: string, at: number): Promise<Result<'authFinish'>> {
  saw(at);
  const { sso } = turn;
  if (sso.attempt !== attempt || !sso.token) {
    return { attempt, ok: false, status: 200, error: 'The sign-in step is no longer readable' };
  }
  turn.sso = NO_TOKEN;
  const { send, provider, store, isLive } = signInWith(preview);
  // Lexus takes the authorization request of an app with its own screens as a POST that carries the token twice
  const result = await provider.signIn(store, async parameters => {
    const reply = await send(AUTHORIZE_URL, {
      method: 'POST',
      redirect: 'manual',
      headers: { Accept: 'application/x-www-form-urlencoded', 'Content-Type': 'application/x-www-form-urlencoded', iPlanetDirectoryPro: sso.token },
      body: new URLSearchParams({ ...parameters, csrf: sso.token, decision: 'allow' }).toString(),
    });
    if (reply.status < 300 || reply.status >= 400) {
      const code = reply.status === 429 || reply.status >= 500 ? 'server' : 'access_denied';
      throw new OAuthError(code, lexusText(record(parse(reply.body))) || `Lexus authorization failed (${reply.status})`, reply.status);
    }
    return reply.headers.location ?? '';
  });
  const { ok, code, error } = result;
  // The sign-in screen words a failure by its status: 0 for no reply, and 200 for a reply that Lexy cannot use
  const status = code === 'network' ? 0 : result.status || 200;
  if (isLive) {
    await recordCall({ endpoint: 'auth-finish', url: TOKEN_URL, method: 'POST', at }, { ok, status, error, body: { ok, code, status: result.status }, detail: 'oauth-exchange' });
    if (!ok && status !== 0) {
      await reportProblem({ at, category: 'sign-in', endpoint: 'auth-finish', status, error: error || code });
    }
  }
  return { attempt, ok, status, error };
}

/** Turns the demo on or off, which decides who answers a sign-in's requests */
export async function useDemo(on: boolean): Promise<Result<'useDemo'>> {
  await (on ? host.keychain.set('lexy.demo', '1') : host.keychain.forget('lexy.demo'));
  return { ok: true, status: 200, error: '' };
}

export async function signOut(at: number): Promise<Result<'signOut'>> {
  saw(at);
  turn.cookies = [];
  turn.sso = NO_TOKEN;
  // Empty what the device holds while Lexus hears of it, which can take as long as a request may
  const revoked = provider().signOut(host.keychain);
  await host.keychain.forget('lexy.demo');
  await forgetVehicles();
  await revoked;
  return { ok: true, status: 200, error: '' };
}

export async function session(at: number): Promise<Result<'session'>> {
  if (at > 0 && at !== turn.runtimeLaunchAt) {
    turn.runtimeLaunchAt = at;
    await remember('launch-at', String(at));
  }
  return currentSession(at);
}

export async function currentSession(at: number): Promise<Result<'session'>> {
  // Forget a session that an early build kept in another form. This one cannot revoke it.
  if (host.keychain.get('lexy.session') !== null) {
    await host.keychain.forget('lexy.session');
    await host.keychain.forget('lexy.demo');
    void logSession(at, 'signed out', 'this build keeps the session differently: sign in again');
    await forgetVehicles();
  }
  const { signedIn, expiresAt, ended } = provider().session(host.keychain);
  if (!signedIn && !ended) {
    void logMissingSession(at);
  }
  return { signedIn, demo: isDemo(), expiresAt, status: signedIn ? 200 : 401, error: ended };
}
