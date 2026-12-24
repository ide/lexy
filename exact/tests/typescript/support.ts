// A phone in memory that runs the app's sources, and the Lexus that it talks to
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import * as app from '../../lexy/app';
import type { Args, Result, Source, Sources, SQLCommand, SQLValue } from '../../lexy/app.contract.d.ts';
import { car as demoCar, server as demoServer } from '../../lexy/demo';
import { installHost, type Host, type ReadGroup, type Reply, type Request } from '../../lexy/host';
import { turn } from '../../lexy/turn';
import { parse, record, type Json } from '../../lexy/wire';

/** The device's clock as a phone starts */
export const NOW = 1_790_900_000_000;

export type Car = Result<'garage'>['car'];
/** A reply, or none at all */
export type Answer = Reply | 'no reply';

export interface Sent extends Request {
  url: string;
  path: string;
  reads?: ReadGroup;
}

const sources: Sources = app;
// What the modules hold as they load, which each call starts from in a realm of its own
const fresh = structuredClone({ turn, demoCar, demoServer });

export class Phone {
  now = NOW;
  readonly lexus = new Lexus(this);
  readonly keychain = new Map<string, string>();
  readonly database = new DatabaseSync(':memory:');
  /** The files of builds before the database, by name */
  readonly files = new Map<string, string | Uint8Array>();
  readonly sent: Sent[] = [];
  /** Answers what the app asks of UIKit */
  native: Host['native'] = async ({ op }) => (op === 'installed' ? { apple: true, google: true, waze: true } : {});
  /** Answers a request to neither of Lexus's hosts */
  elsewhere: (request: Sent) => Answer | Promise<Answer> = ({ url }) => { throw new Error(`The test has no ${url}`); };
  /** Why the Keychain refuses to be written, or read, if it does */
  locked = '';
  unreadable = '';
  /** Whether the database refuses these commands, as on a full disk */
  isFull: (commands: SQLCommand[]) => boolean = () => false;
  /** Whether the database cannot even be read */
  isBroken = false;
  /** What the app read of the database */
  readonly queries: string[] = [];
  /** What the host keeps between calls */
  memory = '';
  private isCalling = false;

  /** Calls a source as Exact does for Contract */
  async ask<S extends Source>(name: S, ...args: Args<S>): Promise<Result<S>> {
    assert(!this.isCalling, `${name} would wait for its turn`);
    installHost(this.host);
    Date.now = (): number => this.now;
    this.isCalling = true;
    try {
      return await sources[name](...args) as Result<S>;
    } finally {
      this.isCalling = false;
      await idle();
    }
  }

  /**
   * Does what a script asks of the host, and answers once the script has nothing left to do. Exact drops a script with
   * its answer, so what it left running gets no further than its next request.
   */
  private async answer<T>(work: () => T | Promise<T>): Promise<T> {
    this.expectCall();
    const answer = await work();
    await idle();
    this.expectCall();
    return answer;
  }

  private expectCall(): void {
    if (!this.isCalling) {
      throw new Error('The call that asked is over');
    }
  }

  /** Quits the app and opens it again */
  relaunch(): void {
    this.memory = '';
  }

  /** Signs in as the screens do: the tree, which ends at once, and then the exchange */
  async signIn(attempt = 1): Promise<Result<'authFinish'>> {
    await this.ask('authStart', attempt, '');
    return this.ask('authFinish', attempt, '', this.now);
  }

  /** Signs in and answers the account's car */
  async withCar(profile: Json = {}): Promise<Car> {
    this.lexus.garage = [{ ...PROFILE, ...profile }];
    await this.signIn();
    const { car } = await this.ask('garage', true, 0, this.now);
    this.sent.length = 0;
    return car;
  }

  rows(sql: string, ...params: SQLInputValue[]): SQLValue[][] {
    const statement = this.database.prepare(sql);
    statement.setReturnArrays(true);
    return statement.all(...params) as unknown as SQLValue[][];
  }

  /** The log that Developer Tools shows, newest first */
  async log(): Promise<{ at: number; kind: string; detail: string }[]> {
    return JSON.parse((await this.ask('sessionLog', 0)).records);
  }

  private readonly host: Host = {
    begin: () => this.answer(() => {
      const { turn: first, demoCar: firstCar, demoServer: firstServer } = structuredClone(fresh);
      Object.assign(turn, first);
      Object.assign(demoCar, firstCar);
      Object.assign(demoServer, firstServer);
      return this.memory;
    }),
    end: memory => this.answer(() => { this.memory = memory; }),
    keychain: {
      get: name => {
        if (this.unreadable) {
          throw new Error(this.unreadable);
        }
        return this.keychain.get(name) ?? null;
      },
      set: (name, value) => this.answer(() => {
        this.unlock();
        this.keychain.set(name, value);
      }),
      forget: name => this.answer(() => {
        this.unlock();
        this.keychain.delete(name);
      }),
    },
    database: {
      query: (sql, params = []) => this.answer(() => {
        this.queries.push(sql);
        this.expectDatabase();
        const columns = this.database.prepare(sql).columns().map(({ name }) => name);
        return { columns, rows: this.rows(sql, ...params as SQLInputValue[]) };
      }),
      write: commands => this.answer(() => {
        this.expectDatabase();
        if (this.isFull(commands)) {
          throw new Error('The disk is full');
        }
        this.database.exec('BEGIN');
        try {
          for (const { sql, params = [] } of commands) {
            this.database.prepare(sql).run(...params as SQLInputValue[]);
          }
          this.database.exec('COMMIT');
        } catch (e) {
          this.database.exec('ROLLBACK');
          throw e;
        }
      }),
    },
    files: {
      list: () => this.answer(() => [...this.files.keys()]),
      read: name => this.answer(() => new Uint8Array(Buffer.from(this.files.get(name) ?? ''))),
      remove: name => this.answer(() => { this.files.delete(name); }),
    },
    native: request => this.answer(() => this.native(request)),
    send: (url, request, reads) => this.answer(async () => {
      const sent = { ...request, url, path: new URL(url).pathname, reads };
      this.sent.push(sent);
      const answer = await (url.includes('.lexusdriverslogin.com/') ? this.lexus.identify(sent)
        : url.includes('.telematicsct.com/') ? this.lexus.answer(sent) : this.elsewhere(sent));
      if (answer === 'no reply') {
        throw new TypeError('The network connection was lost.');
      }
      if (request.renews && !this.locked) {
        keepRefreshToken(this.keychain, request.renews, answer);
      }
      return answer;
    }),
  };

  private expectDatabase(): void {
    if (this.isBroken) {
      throw new Error('The database is damaged');
    }
  }

  private unlock(): void {
    if (this.locked) {
      throw new Error(this.locked);
    }
  }
}

/** Keeps a renewal's refresh token in the session `item`, as the host does before it answers (Renewal.swift) */
export function keepRefreshToken(keychain: Map<string, string>, item: string, { status, body }: Reply): void {
  const { refresh_token: token } = record(parse(body)), session = keychain.get(item);
  if (status >= 200 && status < 300 && typeof token === 'string' && token && session !== undefined) {
    keychain.set(item, JSON.stringify({ ...JSON.parse(session), refreshToken: token }));
  }
}

/** Lets everything that can run do so */
const idle = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

const ISSUER = 'https://login.lexusdriverslogin.com/oauth2/realms/root/realms/tmna-native';

export const PROFILE = { vin: 'VIN1', nickName: 'My Lexus', region: 'US', asiCode: 'A', hwType: 'H', extendedCapabilities: { remoteEngineStartStop: true } };

/**
 * Lexus's identity host, which signs anyone in and spends each refresh token once, and its API, which answers every read
 * of the one car. Tests change what they are about.
 */
export class Lexus {
  /** The token that the next renewal has to send */
  refreshToken = '';
  /** What the token endpoint was sent, and the authorization before it */
  readonly forms: Record<string, string>[] = [];
  readonly revoked: string[] = [];
  /** Answers the steps of a sign-in, which otherwise is over at once */
  tree: (request: Sent) => Answer = () => reply(200, { tokenId: 'sso-token' });
  /** Answers the next requests for a token in place of a new one */
  readonly tokens: (Answer | ((form: Record<string, string>) => Answer | Promise<Answer>))[] = [];
  /** Answers the authorization in place of a redirect with a code */
  authorization?: Answer;
  /** Answers a revocation */
  revocation: () => Answer | Promise<Answer> = () => reply(200, {});

  garage: Json[] = [PROFILE];
  /** What the API answers in the payload of each path's last part */
  readonly payloads: Record<string, unknown> = {
    status: { status: { occurrenceDate: '2026-10-01T10:00:00Z', vehicleStatus: [], telemetry: telemetry(62) } },
  };
  /** The access tokens that have lapsed, and what a request with one is answered */
  readonly lapsed = new Set<string>();
  refusal = 403;
  /** Answers the API's requests in place of the payloads, when it answers at all */
  instead: (request: Sent) => Answer | undefined = () => undefined;
  private nonce = '';
  private count = 0;
  private readonly phone: Phone;

  constructor(phone: Phone) {
    this.phone = phone;
  }

  answer(request: Sent): Answer {
    if (this.lapsed.has(request.headers.Authorization)) {
      return reply(this.refusal, { message: 'Unauthorized' });
    }
    const last = request.path.slice(request.path.lastIndexOf('/') + 1);
    return this.instead(request) ?? reply(200, { payload: last === 'guid' ? this.garage : this.payloads[last] ?? {} });
  }

  /** Lets the access token that the app holds lapse */
  lapse(): void {
    this.lapsed.add(`Bearer access-${this.count}`);
  }

  async identify(request: Sent): Promise<Answer> {
    const form = Object.fromEntries(new URLSearchParams(request.body));
    if (request.path.endsWith('/authenticate')) {
      return this.tree(request);
    }
    if (request.path.endsWith('/token/revoke')) {
      this.revoked.push(form.token);
      return this.revocation();
    }
    this.forms.push(form);
    if (request.path.endsWith('/authorize')) {
      this.nonce = form.nonce;
      return this.authorization ?? redirect(form.redirect_uri, { code: 'test-code', state: form.state });
    }
    const next = this.tokens.shift();
    if (next) {
      return typeof next === 'function' ? next(form) : next;
    }
    if (form.grant_type === 'refresh_token' && form.refresh_token !== this.refreshToken) {
      return reply(400, { error: 'invalid_grant' });
    }
    return this.issue(form.grant_type === 'authorization_code' ? { nonce: this.nonce } : {});
  }

  /** A reply with new tokens, dated by the phone's clock */
  issue(claims: Json = {}, fields: Json = {}): Reply {
    const issued = Math.floor(this.phone.now / 1000);
    this.refreshToken = `refresh-${++this.count}`;
    return reply(200, {
      access_token: `access-${this.count}`, refresh_token: this.refreshToken, token_type: 'Bearer', expires_in: 3600,
      id_token: jwt({ iss: ISSUER, sub: 'user-1', aud: 'oneappsdkclient', iat: issued, exp: issued + 3600, extension_tmsguid: 'guid-1', ...claims }),
      ...fields,
    }, { date: new Date(this.phone.now).toUTCString() });
  }
}

export const telemetry = (fuel: unknown): Json => ({ fugage: { value: fuel }, rage: { value: 214 }, odo: { value: 12482 } });

export const reply = (status: number, body: unknown, headers: Record<string, string> = {}): Reply =>
  ({ status, headers, body: typeof body === 'string' ? body : JSON.stringify(body) });

export function redirect(address: string, parameters: Record<string, string>): Reply {
  return { status: 302, headers: { location: `${address}?${new URLSearchParams(parameters)}` }, body: '' };
}

export const jwt = (claims: Json): string => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;

/** What the session log calls a token */
export const print = (token: string): string => createHash('sha256').update(token).digest('hex').slice(0, 6);
