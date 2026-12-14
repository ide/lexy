import * as app from './app';
import type { Args, NativeModule, Result, Source, Sources, Storage, Store } from './app.contract.d.ts';
import { installServices } from './data';

export type Answer = <S extends Source>(name: S, args: Args<S>, store: Store, storage: Storage, module: NativeModule | null) => Result<S> | Promise<Result<S>>;

// Each check runs in its own Bun process. Exercise the same positional exports as the Ibex carrier.
const sources: Sources = app;
export const answer: Answer = (name, args, store, storage, module) => {
  installServices(store, storage, module);
  return sources[name](...args);
};

type SessionHistory = Omit<Result<'sessionLog'>, 'records'> & { events: { at: number; kind: string; detail: string }[] };

export async function readLog(args: Args<'sessionLog'>, store: Store, storage: Storage): Promise<SessionHistory> {
  const { records, ...summary } = await answer('sessionLog', args, store, storage, null);
  return { ...summary, events: JSON.parse(records) };
}
