// Settings → Developer Tools → Performance: how long launches and screens took to draw, which RouteClock.swift measures
import type { Result } from './app.contract.d.ts';
import { choose } from './database';
import { host } from './host';
import { logSession } from './session-log';
import { list, number, record, text } from './wire';

type Observed = Result<'observed'>;
type Sample = Observed['metrics'][number];

// As many as RouteClock keeps
const SAMPLES = 200;

/** The samples after `clearedAt`, newest first, with the latest launch's and each launch metric's median */
export async function observed(clearedAt: number): Promise<Observed> {
  const began = Date.now();
  try {
    const { session, samples } = await recorded(SAMPLES);
    const read = Date.now();
    const metrics = samples.filter(({ time }) => time > clearedAt).map(sample => (sample.category === 'appStartup' ? { ...sample, route: '' } : sample));
    const launches = metrics.filter(({ category }) => category === 'appStartup');
    const launch = launches[0]?.session ?? session;
    const answer = {
      ok: true, session, launch, metrics,
      latest: launches.filter(sample => sample.session === launch),
      summary: [...new Set(launches.map(({ name }) => name))].map(name => {
        const values = launches.filter(sample => sample.name === name).map(({ value }) => value);
        return { name, count: values.length, median: median(values) };
      }),
    };
    const ended = Date.now();
    void logSession(began, 'performance data', `ready; total=${ended - began} ms; Observe=${read - began} ms; processing=${ended - read} ms; rows=${samples.length}`);
    return answer;
  } catch {
    const total = Date.now() - began;
    void logSession(began, 'performance data', `failed; total=${total} ms; Observe=${total} ms; processing=unavailable; rows=0`);
    return { ok: false, session: '', launch: '', latest: [], metrics: [], summary: [] };
  }
}

/** Hides the samples recorded so far, which RouteClock drops as they age */
export async function clearObserved(): Promise<Result<'clearObserved'>> {
  const newest = await recorded(1).catch(() => null);
  if (!newest) {
    return { ok: false, clearedAt: 0 };
  }
  const clearedAt = newest.samples[0]?.time ?? 0;
  if (clearedAt > 0) {
    await choose('observe-cleared', String(clearedAt));
  }
  return { ok: true, clearedAt };
}

async function recorded(limit: number): Promise<{ session: string; samples: Sample[] }> {
  const { session, metrics } = await host.native({ op: 'observe', limit });
  return {
    session: text(session),
    samples: list(metrics).map(record).map(sample => ({
      session: text(sample.session), time: number(sample.time), category: text(sample.category), name: text(sample.name), value: number(sample.value), route: text(sample.route),
    })),
  };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b), middle = (sorted.length - 1) / 2;
  return (sorted.at(Math.floor(middle))! + sorted.at(Math.ceil(middle))!) / 2;
}
