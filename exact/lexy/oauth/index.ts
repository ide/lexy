// An OAuth 2.0 and OpenID Connect client for one provider: the authorization code flow with PKCE, sent by the app's own
// sign-in screens, renewal with rotated refresh tokens, and revocation at sign-out. Adapted from expo/exact
// packages/oauth at b7232e06c5; LICENSE in this directory covers it.
//
// Only one call runs at a time (TurnGate.swift), so what the store holds changes only by this call's hand.
// The device's clock may be wrong, so times come from the `Date` of the replies (RFC 9110 §6.6.1).
import type { Reply, Request, Send } from '../host';
import { fromBase64url, parse, record, toBase64url, type Json } from '../wire';

export interface OAuthConfig {
  issuer: string;
  endpoints: { token: string; revocation: string };
  clientId: string;
  scopes: string[];
  /** Where the provider sends the person back to */
  callback: string;
  /** The Keychain item that holds the session */
  key: string;
  /** The statuses that the API answers an expired access token with */
  expiredStatus: number[];
  send: Send;
  log?(event: OAuthEvent): void;
}

export interface OAuthStore {
  get(name: string): string | null;
  set(name: string, value: string): void | Promise<void>;
  forget(name: string): void | Promise<void>;
  /** Keeps the app running through a renewal, until the function it answers is called */
  beginRefresh?(): Promise<() => Promise<void>>;
}

export interface OAuthSession {
  signedIn: boolean;
  /** When the access token expires, in epoch milliseconds by the provider's clock; 0 when unknown */
  expiresAt: number;
  /** Why the last session ended, for the person; "" unless it did */
  ended: string;
}

export interface OAuthResult {
  ok: boolean;
  code: string;
  error: string;
  /** The status of the reply that failed, 400 or over; else 0 */
  status: number;
}

export interface OAuthProvider {
  session(store: OAuthStore): OAuthSession;
  /** Keeps the session that `authorize` starts: it sends the authorization request and answers where that redirected */
  signIn(store: OAuthStore, authorize: (parameters: Record<string, string>) => Promise<string>): Promise<OAuthResult>;
  signOut(store: OAuthStore): Promise<void>;
  /** Sends the access token with a request, and renews it once when the API refuses it */
  fetch(store: OAuthStore, url: string, request: Request): Promise<Reply>;
  /** The claims of the session's ID token; {} while signed out */
  claims(store: OAuthStore): Json;
}

/**
 * What the session did, for a log. It names a refresh token by the first hex digits of its SHA-256, "" for none.
 * `refresh-failed` keeps the session and `ended` does not; their status is 0 unless a reply failed.
 */
export type OAuthEvent =
  | { type: 'signed-in'; token: string }
  | { type: 'refreshed'; sent: string; got: string; expiresIn: number }
  | { type: 'refresh-failed' | 'ended'; sent: string; status: number; code: string }
  | { type: 'refused'; status: number; url: string }
  | { type: 'signed-out' };

/** What a session remembers in memory between calls, by its key */
export interface OAuthRetries {
  /** The access token that the API refused right after it was issued, and the reply's date */
  refused: [string, { token: string; at: number }][];
  /** Tokens of ended sessions that the provider has not heard about, oldest first */
  revocations: [string, Owed[]][];
}

type Owed = { refreshToken?: string; accessToken?: string };

export class OAuthError extends Error {
  declare readonly code: string;
  declare readonly status: number;
  /** The person must sign in again */
  declare readonly signedOut: boolean;

  constructor(code: string, message: string, status = 0, signedOut = false) {
    super(message);
    this.code = code;
    this.status = status;
    this.signedOut = signedOut;
  }
}

/** What the Keychain item holds: a session, or why the last one ended */
interface Kept {
  issuer?: string;
  /** Claims of the sign-in's ID token, which a renewed one must repeat (OpenID Connect Core §12.2) */
  first?: Json;
  accessToken?: string;
  refreshToken?: string;
  idToken?: string;
  expiresAt?: number;
  scopes?: string[];
  tokenEndpoint?: string;
  revocationEndpoint?: string;
  ended?: string;
}

interface TokenReply {
  status: number;
  /** In epoch milliseconds, 0 when the reply carries none */
  date: number;
  fields: Json;
  /** An OAuth error code, "server" or "invalid_response"; "" for a usable reply */
  error: string;
}

const TOKEN_TIMEOUT_MS = 60_000;
const SKEW_MS = 5 * 60_000;
const REVOCATIONS_LIMIT = 32 * 1024;
// The codes that ask for a new sign-in (OpenID Connect Core §3.1.2.6)
const SIGN_IN_AGAIN = ['interaction_required', 'login_required', 'account_selection_required', 'consent_required'];
const MISCONFIGURED = ['invalid_client', 'unauthorized_client', 'unsupported_grant_type', 'invalid_scope', 'invalid_request'];

export function oauth(config: OAuthConfig, retries: OAuthRetries): OAuthProvider {
  function read(store: OAuthStore): Kept {
    return record(parse(store.get(config.key) ?? '')) as Kept;
  }

  function session(store: OAuthStore): OAuthSession {
    const kept = read(store);
    return { signedIn: !!kept.accessToken, expiresAt: kept.expiresAt ?? 0, ended: kept.accessToken ? '' : kept.ended ?? '' };
  }

  async function signIn(store: OAuthStore, authorize: (parameters: Record<string, string>) => Promise<string>): Promise<OAuthResult> {
    let kept: Kept;
    try {
      const state = random(32), verifier = random(32), nonce = random(16);
      const back = await authorize({
        response_type: 'code',
        client_id: config.clientId,
        redirect_uri: config.callback,
        scope: config.scopes.join(' '),
        state,
        code_challenge: toBase64url(await sha256(verifier)),
        code_challenge_method: 'S256',
        nonce,
      });
      const reply = await requestToken(config.endpoints.token, {
        grant_type: 'authorization_code', code: codeFrom(back, state, config), redirect_uri: config.callback, code_verifier: verifier,
      });
      if (reply.error) {
        throw refusal(reply);
      }
      const { iss, sub, aud, azp, nonce: named } = claimsOf(reply.fields.id_token) ?? {};
      const wrong = unusable(reply.fields)
        || (reply.fields.id_token ? misissued(reply.fields.id_token, reply.date, config, { nonce }) : 'the provider sent no ID token');
      if (wrong) {
        throw new OAuthError('invalid_response', `Sign-in failed: ${wrong}.`);
      }
      kept = keep(reply, { first: { iss, sub, aud, azp, nonce: named } });
    } catch (e) {
      return e instanceof OAuthError
        ? { ok: false, code: e.code, error: e.message, status: failedStatus(e.status) }
        : { ok: false, code: 'network', error: 'Sign-in could not finish. Try again.', status: 0 };
    }
    await store.set(config.key, JSON.stringify(kept));
    config.log?.({ type: 'signed-in', token: await print(kept.refreshToken) });
    return { ok: true, code: '', error: '', status: 0 };
  }

  async function signOut(store: OAuthStore): Promise<void> {
    const { accessToken, refreshToken } = read(store);
    if (accessToken) {
      config.log?.({ type: 'signed-out' });
    }
    await store.forget(config.key);
    const revocations = new Map(retries.revocations), owed = revocations.get(config.key) ?? [];
    if (accessToken) {
      owed.push(refreshToken ? { refreshToken } : { accessToken });
    }
    // Revoke the newest first, and leave the rest for the next sign-out when Lexus cannot take one. The session is gone
    // whatever the answer (RFC 7009 §2.2).
    for (let last = owed.pop(); last; last = owed.pop()) {
      const heard = await requestToken(config.endpoints.revocation, {
        token: last.refreshToken ?? last.accessToken ?? '', token_type_hint: last.refreshToken ? 'refresh_token' : 'access_token',
      }).then(({ status }) => status !== 429 && status < 500, () => false);
      if (!heard) {
        owed.push(last);
        break;
      }
    }
    // Drop the oldest over a limit, as the host keeps only so much between calls
    while (JSON.stringify(owed).length > REVOCATIONS_LIMIT) {
      owed.shift();
    }
    retries.revocations = [...revocations.set(config.key, owed)].filter(([, tokens]) => tokens.length);
  }

  async function authorizedFetch(store: OAuthStore, url: string, request: Request): Promise<Reply> {
    const kept = read(store);
    if (!kept.accessToken) {
      throw new OAuthError('signed_out', kept.ended ?? 'Not signed in.', 0, true);
    }
    const ask = (token?: string): Promise<Reply> =>
      answered(url, { ...request, headers: { ...request.headers, Authorization: `Bearer ${token}` }, redirect: 'manual' });
    const reply = await ask(kept.accessToken);
    if (!config.expiredStatus.includes(reply.status) || !mayRenew(reply, kept)) {
      return reply;
    }
    const { accessToken = '' } = await renew(store, kept);
    const again = await ask(accessToken);
    if (config.expiredStatus.includes(again.status)) {
      retries.refused = [...new Map(retries.refused).set(config.key, { token: accessToken, at: dateOf(again) })];
      config.log?.({ type: 'refused', status: again.status, url });
    }
    return again;
  }

  // Renew a token that the API refused right after issuing it only once it has expired by the API's own date or, when its
  // expiry is unknown, a minute later. Otherwise each read of an API that keeps refusing would spend a refresh token.
  function mayRenew(reply: Reply, kept: Kept): boolean {
    const refused = new Map(retries.refused).get(config.key), date = dateOf(reply);
    if (!refused || refused.token !== kept.accessToken || !date) {
      return true;
    }
    return date >= (kept.expiresAt || refused.at + 60_000);
  }

  // Keep the session through any failure except one that ends it, since Lexus may not have spent the refresh token
  async function renew(store: OAuthStore, kept: Kept): Promise<Kept> {
    const finish = await store.beginRefresh?.();
    try {
      return await exchange(store, kept);
    } catch (e) {
      if (e instanceof OAuthError) {
        if (e.signedOut) {
          await store.set(config.key, JSON.stringify({ ended: e.message }));
        }
        const type = e.signedOut ? 'ended' : 'refresh-failed';
        config.log?.({ type, sent: await print(kept.refreshToken), status: failedStatus(e.status), code: e.code });
      }
      throw e;
    } finally {
      await finish?.();
    }
  }

  async function exchange(store: OAuthStore, kept: Kept): Promise<Kept> {
    const sent = kept.refreshToken;
    if (!sent) {
      throw new OAuthError('invalid_grant', 'The session has expired. Sign in again.', 0, true);
    }
    const scopes = kept.scopes?.length ? kept.scopes : config.scopes;
    const reply = await requestToken(config.endpoints.token, { grant_type: 'refresh_token', refresh_token: sent, scope: scopes.join(' ') });
    if (reply.error === 'invalid_response' && reply.status < 300) {
      throw new OAuthError('network', `${new URL(config.endpoints.token).origin}'s reply was cut off.`, reply.status);
    }
    if (SIGN_IN_AGAIN.includes(reply.error)) {
      throw new OAuthError(reply.error, 'The provider asks you to sign in again.', reply.status, true);
    }
    if (reply.error === 'invalid_grant') {
      throw new OAuthError(reply.error, 'The provider ended the session. Sign in again.', reply.status, true);
    }
    if (reply.error) {
      throw refusal(reply);
    }
    // Check the ID token before keeping anything, as a reply for someone else is not this session's to use
    const { id_token: idToken, refresh_token: rotated } = reply.fields;
    const wrong = idToken === undefined ? '' : misissued(idToken, reply.date, config, { first: kept.first ?? claimsOf(kept.idToken) });
    if (wrong) {
      throw new OAuthError('invalid_response', `The session cannot continue: ${wrong}. Sign in again.`, reply.status, true);
    }
    const unreadable = unusable(reply.fields);
    if (unreadable) {
      // Keep the new refresh token even so, as Lexus has spent the one it was sent (RFC 9700 §4.14.2)
      if (typeof rotated === 'string' && rotated) {
        await store.set(config.key, JSON.stringify({ ...kept, refreshToken: rotated }));
      }
      throw new OAuthError('invalid_response', `The provider's reply was unreadable: ${unreadable}.`, reply.status);
    }
    const next = keep(reply, kept);
    await store.set(config.key, JSON.stringify(next));
    config.log?.({ type: 'refreshed', sent: await print(sent), got: await print(next.refreshToken), expiresIn: lifetime(reply.fields) ?? 0 });
    return next;
  }

  // The session that a token reply makes of `before` (RFC 6749 §5.1, §6)
  function keep({ fields, date }: TokenReply, before: Kept): Kept {
    const granted = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
    const seconds = lifetime(fields);
    return {
      issuer: config.issuer,
      first: before.first,
      accessToken: granted(fields.access_token),
      refreshToken: granted(fields.refresh_token) ?? before.refreshToken,
      idToken: granted(fields.id_token) ?? before.idToken,
      expiresAt: seconds !== undefined && date ? date + seconds * 1000 : 0,
      scopes: typeof fields.scope === 'string' ? fields.scope.split(' ').filter(Boolean) : before.scopes ?? config.scopes,
      // An earlier build, to which a failed update returns, ends a session that does not name its endpoints
      tokenEndpoint: config.endpoints.token,
      revocationEndpoint: config.endpoints.revocation,
    };
  }

  async function requestToken(endpoint: string, fields: Record<string, string>): Promise<TokenReply> {
    const reply = await answered(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ ...fields, client_id: config.clientId }).toString(),
      // Lexus spends a refresh token on receiving it, so giving up on a slow reply would sign the person out
      timeout: TOKEN_TIMEOUT_MS,
    });
    const { status } = reply, body = parse(reply.body), found = record(body);
    // A 429 or 5xx is the server's failure whatever its body says: an OAuth refusal is a 400 or 401 (RFC 6749 §5.2)
    const error = status === 429 || status >= 500 ? 'server'
      : typeof found.error === 'string' && found.error ? found.error
        : status < 200 || status >= 300 || body !== found ? 'invalid_response' : '';
    return { status, date: dateOf(reply), fields: found, error };
  }

  async function answered(url: string, request: Request): Promise<Reply> {
    try {
      return await config.send(url, request);
    } catch {
      throw new OAuthError('network', `${new URL(url).origin} did not answer.`);
    }
  }

  function claims(store: OAuthStore): Json {
    const kept = read(store);
    return (kept.accessToken && claimsOf(kept.idToken)) || {};
  }

  return { session, signIn, signOut, fetch: authorizedFetch, claims };
}

// The code in the address that the provider sent the person back to (RFC 6749 §4.1.2, RFC 9207 §2.4)
function codeFrom(back: string, state: string, { callback, issuer }: OAuthConfig): string {
  const [address] = back.split(/[?#]/, 1), scheme = callback.indexOf(':');
  if (/[\s\u0000-\u001f\u007f-\u009f]/.test(back)
    || address.slice(0, scheme).toLowerCase() !== callback.slice(0, scheme) || address.slice(scheme) !== callback.slice(scheme)) {
    throw new OAuthError('invalid_response', 'Sign-in failed: the provider did not send the person back to the app.');
  }
  const query = new URL(back).searchParams;
  // The parameter's value when it is given exactly once
  const only = (name: string): string | undefined => {
    const [value, ...others] = query.getAll(name);
    return others.length ? undefined : value;
  };
  if (only('state') !== state) {
    throw new OAuthError('state_mismatch', 'Sign-in failed: the reply was for another sign-in.');
  }
  if (query.has('iss') && only('iss') !== issuer) {
    throw new OAuthError('issuer_mismatch', 'Sign-in failed: the reply came from another server.');
  }
  if (query.has('error')) {
    const error = only('error');
    if (error === undefined || query.has('code')) {
      throw new OAuthError('invalid_response', 'Sign-in failed: the reply was malformed.');
    }
    throw new OAuthError(error, error === 'access_denied' ? 'Sign-in was declined.' : `Sign-in failed (${error}).`);
  }
  const code = only('code');
  if (!code) {
    throw new OAuthError('invalid_response', 'Sign-in failed: the reply had no code.');
  }
  return code;
}

function refusal({ error, status }: TokenReply): OAuthError {
  const why = error === 'server' || error === 'temporarily_unavailable' ? `The provider answered ${status}. Try again later.`
    : error === 'invalid_response' ? 'The provider\'s reply was unreadable.'
      : MISCONFIGURED.includes(error) ? `The app's sign-in settings were refused (${error}).`
        : `The provider refused (${error}).`;
  return new OAuthError(error, why, status);
}

// Why a successful token reply cannot be used (RFC 6749 §5.1); "" when it can
function unusable({ access_token: accessToken, token_type: type }: Json): string {
  if (typeof accessToken !== 'string' || !accessToken) {
    return 'no access token';
  }
  if (typeof type !== 'string' || !type) {
    return 'no token type';
  }
  return type.toLowerCase() === 'bearer' ? '' : `token type ${type} is not Bearer`;
}

// Why an ID token is not this session's (OpenID Connect Core §3.1.3.7, §12.2); "" when it is. Its signature needs no check,
// as it came straight from the token endpoint over HTTPS. A sign-in's must carry its `nonce`; a renewed one must repeat the
// `first` one's claims, of which the issuer and audience are the configuration's.
function misissued(token: unknown, now: number, { issuer, clientId }: OAuthConfig, { nonce, first }: { nonce?: string; first?: Json | null }): string {
  const claims = claimsOf(token);
  if (!claims) {
    return 'the ID token is unreadable';
  }
  const { iss, sub, aud, exp, iat, azp } = claims;
  const audience: unknown[] = Array.isArray(aud) ? aud : [aud];
  if (typeof iss !== 'string' || typeof sub !== 'string' || typeof exp !== 'number' || typeof iat !== 'number' || !audience.every(name => typeof name === 'string')) {
    return 'the ID token lacks a required claim';
  }
  if (iss !== issuer) {
    return 'the ID token is from another issuer';
  }
  if (!audience.includes(clientId)) {
    return 'the ID token is for another app';
  }
  if (audience.some(name => name !== clientId)) {
    return 'the ID token names an audience the app does not trust';
  }
  if (azp !== undefined && azp !== clientId) {
    return 'the ID token is for another app';
  }
  if (now && exp * 1000 + SKEW_MS < now) {
    return 'the ID token has expired';
  }
  if (first && (sub !== first.sub || azp !== first.azp)) {
    return 'the ID token is for another account';
  }
  // A renewed ID token may leave the nonce out
  const isOther = first ? claims.nonce !== undefined && claims.nonce !== first.nonce : nonce !== undefined && claims.nonce !== nonce;
  return isOther ? 'the ID token is for another sign-in' : '';
}

function claimsOf(token: unknown): Json | null {
  const [, part] = typeof token === 'string' ? token.split('.') : [];
  if (!part) {
    return null;
  }
  try {
    const bytes = Uint8Array.from(fromBase64url(part), character => character.charCodeAt(0));
    const claims = parse(new TextDecoder().decode(bytes));
    return claims === record(claims) ? claims as Json : null;
  } catch {
    return null;
  }
}

// `expires_in` in seconds, which may come as digits
function lifetime({ expires_in: seconds }: Json): number | undefined {
  if (typeof seconds === 'string') {
    return /^\d+$/.test(seconds) ? Number(seconds) : undefined;
  }
  return typeof seconds === 'number' && Number.isInteger(seconds) && seconds >= 0 ? seconds : undefined;
}

const failedStatus = (status: number): number => (status >= 400 ? status : 0);

const dateOf = (reply: Reply): number => Date.parse(reply.headers.date ?? '') || 0;

const random = (length: number): string => toBase64url(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(length))));

async function print(token: string | undefined): Promise<string> {
  if (!token) {
    return '';
  }
  return Array.from((await sha256(token)).slice(0, 3), character => character.charCodeAt(0).toString(16).padStart(2, '0')).join('');
}

/** A digest as a string whose characters are bytes */
async function sha256(value: string): Promise<string> {
  return String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));
}
