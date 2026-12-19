import {
  PROVIDER_PLUGIN_PROTOCOL,
  type ProviderPluginDescriptor,
  providerPluginDescriptorSchema,
} from '@archon/provider-contract/plugin/wire';
import { z } from 'zod';
import pkg from '../package.json';
import { VIBE_CAPABILITIES } from './capabilities';
import { configSchemas } from './config';

export const VIBE_PROVIDER_ID = 'vibe';
export const VIBE_PROVIDER_VERSION: string = pkg.version;

export const descriptor: ProviderPluginDescriptor = providerPluginDescriptorSchema.parse({
  protocol: PROVIDER_PLUGIN_PROTOCOL,
  id: VIBE_PROVIDER_ID,
  displayName: 'Mistral Vibe',
  version: VIBE_PROVIDER_VERSION,
  capabilities: VIBE_CAPABILITIES,
  // Vibe authenticates itself (`vibe --setup`, its keyring or ~/.vibe/.env); Archon delivers
  // no credential to it.
  credentials: { kind: 'static', specs: [] },
  configSchema: z.toJSONSchema(configSchemas.install, { io: 'input' }),
  config: {
    install: z.toJSONSchema(configSchemas.install, { io: 'input' }),
    run: z.toJSONSchema(configSchemas.run, { io: 'input' }),
    snapshot: z.toJSONSchema(configSchemas.snapshot, { io: 'input' }),
    stripUnknownKeys: true,
  },
});
