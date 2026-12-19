import { serveProvider } from '@archon/provider-contract/plugin';
import { descriptor } from './descriptor';
import { VibeProvider } from './provider';

export { descriptor };

if (import.meta.main) {
  await serveProvider({ descriptor, create: () => new VibeProvider() });
}
