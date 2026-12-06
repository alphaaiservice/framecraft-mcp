import { ConfirmStore, Toolkit, type ToolkitOptions } from '../src/core.js';
import { clientFor, type Api } from './helpers.js';

/** A toolkit over the mocked API; waiting never really sleeps. */
export function kit(api: Api, options: ToolkitOptions = {}): Toolkit {
  return new Toolkit(clientFor(api), { confirm: new ConfirmStore('test-secret'), sleep: async () => {}, ...options });
}
