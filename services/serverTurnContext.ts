import { AsyncLocalStorage } from 'node:async_hooks';
import { installTurnContextProvider, type TurnContext } from './turnContext';

/**
 * Server-only `AsyncLocalStorage` provider for `services/turnContext.ts`.
 * Never import this module from browser code.
 */
const storage = new AsyncLocalStorage<TurnContext>();
// Preserved across `storage.exit()` so shared work (identity, snapshots, club managers) never
// inherits the caller's abort signal or call cap, yet still attributes any model call it starts
// back to the triggering turn's meter (preventing zero-call refund abuse).
const sharedCallStorage = new AsyncLocalStorage<() => void>();

export function installServerTurnContext(): void {
  installTurnContextProvider({
    get: () => storage.getStore(),
    run: (ctx, fn) =>
      sharedCallStorage.run(
        () => ctx.meter.recordSharedCall(),
        () => storage.run(ctx, fn),
      ),
    exit: (fn) => storage.exit(fn),
    notifySharedCall: () => sharedCallStorage.getStore()?.(),
  });
}
