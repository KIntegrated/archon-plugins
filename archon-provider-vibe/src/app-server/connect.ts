// Starts a dedicated vibe-app-server and completes its handshake.
import { VIBE_PROVIDER_VERSION } from '../descriptor';
import type { ClientHookDefinition } from '../hooks';
import {
  type NotificationHandler,
  type ServerRequestHandler,
  UnsupportedServerRequest,
  VibeAppServer,
  VibeProcessError,
  VibeProtocolError,
} from './rpc';
import { initializeResultSchema, VIBE_APP_SERVER_PROTOCOL_VERSION } from './wire';

export const VIBE_APP_SERVER_BINARY = 'vibe-app-server';

/** The executable to run: the configured path, else `vibe-app-server` on the run's PATH. */
export function resolveAppServerBinary(
  configured: string | undefined,
  env: NodeJS.ProcessEnv
): string {
  if (configured) return configured;
  const found = Bun.which(VIBE_APP_SERVER_BINARY, { PATH: env.PATH ?? '' });
  if (!found) {
    throw new VibeProcessError(
      'spawn_failed',
      `${VIBE_APP_SERVER_BINARY} is not on PATH: install Mistral Vibe (uv tool install mistral-vibe) or set assistants.vibe.vibeAppServerPath`,
      'ENOENT'
    );
  }
  return found;
}

export interface ConnectOptions {
  binary: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  hooks?: readonly ClientHookDefinition[];
  /** Hook ids whose registration is best-effort: a vibe that refuses them at `initialize`
   * (an unknown hook type) is retried without them. Governance hooks are never listed here. */
  optionalHooks?: readonly string[];
  onServerRequest?: ServerRequestHandler;
  onNotification?: NotificationHandler;
  onClosed?: (error: Error | undefined) => void;
}

export interface Connection {
  server: VibeAppServer;
  vibeVersion: string;
}

export async function connect(options: ConnectOptions): Promise<Connection> {
  const server = VibeAppServer.start({
    binary: options.binary,
    cwd: options.cwd,
    env: options.env,
    onServerRequest:
      options.onServerRequest ??
      (async method => {
        throw new UnsupportedServerRequest(method);
      }),
    onNotification: options.onNotification ?? (() => {}),
    ...(options.onClosed ? { onClosed: options.onClosed } : {}),
  });
  try {
    const hooks = options.hooks ?? [];
    const optional = new Set(options.optionalHooks ?? []);
    const sendInitialize = (defs: readonly ClientHookDefinition[]) =>
      server.request('initialize', {
        clientInfo: { name: 'archon', version: VIBE_PROVIDER_VERSION },
        capabilities:
          defs.length > 0 ? { clientHooks: ['hooks/invoke'], clientHookDefinitions: defs } : {},
      });
    // A failed `initialize` leaves the connection uninitialized, so it can be sent again.
    let sent = hooks;
    let raw: unknown;
    try {
      raw = await sendInitialize(hooks);
    } catch (error) {
      const reduced = hooks.filter(hook => !optional.has(hook.id));
      if (reduced.length === hooks.length) throw error;
      // A vibe that predates an optional hook type refuses the whole definition list.
      // Retry without it; a refusal of a governance hook still fails here, unchanged.
      sent = reduced;
      raw = await sendInitialize(reduced);
    }
    const init = initializeResultSchema.safeParse(raw);
    if (!init.success)
      throw new VibeProtocolError('vibe-app-server answered initialize with an unknown shape');
    if (init.data.protocolVersion !== VIBE_APP_SERVER_PROTOCOL_VERSION) {
      throw new VibeProtocolError(
        `vibe-app-server ${init.data.serverInfo.version} speaks protocol ${String(init.data.protocolVersion ?? 'unversioned')}; this provider speaks ${String(VIBE_APP_SERVER_PROTOCOL_VERSION)}`
      );
    }
    // Governance must be in place before any session opens: a hook vibe did not register
    // would let every tool call through unchecked (e.g. VIBE_DISABLE_CLIENT_HOOKS=1).
    // Only the governance hooks are required; an optional one missing just means no
    // per-call usage evidence.
    const registered = new Set(init.data.registeredClientHooks ?? []);
    const missing = sent
      .filter(hook => !optional.has(hook.id) && !registered.has(hook.id))
      .map(hook => hook.id);
    if (missing.length > 0) {
      throw new VibeProtocolError(
        `vibe-app-server did not register Archon's hooks (${missing.join(', ')}); the node's tool policy cannot be enforced`
      );
    }
    server.notify('initialized', {});
    return { server, vibeVersion: init.data.serverInfo.version };
  } catch (error) {
    await server.close();
    throw error;
  }
}
