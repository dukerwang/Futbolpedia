import { AsyncLocalStorage } from 'node:async_hooks';
import { installTurnContextProvider, type TurnContext } from './turnContext';

/**
 * Server-only `AsyncLocalStorage` provider for `services/turnContext.ts`.
 * Never import this module from browser code.
 */
const storage = new AsyncLocalStorage<TurnContext>();

export function installServerTurnContext(): void {
  installTurnContextProvider({
    get: () => storage.getStore(),
    run: (ctx, fn) => storage.run(ctx, fn),
    exit: (fn) => storage.exit(fn),
  });
}
