import * as app from './app';
import type { Args, NativeModule, Result, Source, Sources, Storage, Store } from './app.contract.d.ts';
import { installServices } from './data';

export type Answer = <S extends Source>(name: S, args: Args<S>, store: Store, storage: Storage, module: NativeModule | null) => Result<S> | Promise<Result<S>>;

export { overlay } from './data';

// Each check runs in its own Bun process. Exercise the same positional exports as the Ibex carrier.
const sources: Sources = app;
export const answer: Answer = (name, args, store, storage, module) => {
  installServices(store, storage, module);
  return sources[name](...args);
};
