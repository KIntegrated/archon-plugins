// Archon provider for the Mistral Vibe CLI, over vibe-app-server's JSON-RPC protocol.
//
// Each turn starts a dedicated `vibe-app-server`, registers Archon's client hooks, opens or
// resumes the session, runs one turn and stops the session so vibe persists it. A later turn
// resumes it by id in a new process. The server is dedicated, not vibe's shared one, because
// client hooks are refused on a shared or multiplexed server.
import { randomUUID } from 'node:crypto';
import {
  buildProviderSubprocessEnv,
  type CredentialStatus,
  clampEffort,
  type EffortRung,
  type IAgentProvider,
  InvalidProviderRunConfigError,
  isEffortRung,
  type MessageChunk,
  type ProviderCapabilities,
  type ProviderDiagnostics,
  type ProviderEvent,
  type ProviderModelCatalog,
  type ProviderResult,
  type SendQueryOptions,
  systemPromptText,
  TURN_MESSAGE_REFUSED_WARNING_CODE,
} from '@archon/provider-contract';
import { VIBE_CAPABILITIES, VIBE_EFFORTS } from './capabilities';
import { parseVibeConfig, type VibeConfig } from './config';
import { type Connection, connect, resolveAppServerBinary } from './app-server/connect';
import { UnsupportedServerRequest, type VibeAppServer, VibeProtocolError } from './app-server/rpc';
import {
  VIBE_APP_SERVER_PROTOCOL_VERSION,
  configReadSchema,
  hookInvokeSchema,
  sessionOpenResultSchema,
  setupStatusSchema,
  turnStartResultSchema,
} from './app-server/wire';
import { VIBE_PROVIDER_ID } from './descriptor';
import { classifyStartError, type StartFailure } from './failure';
import { HookController, MODEL_CALL_USAGE_HOOK_ID, type NodeHooks } from './hooks';
import { parseStructuredReply, withSchemaInstructions } from './structured-output';
import { TurnProjector } from './turn';

/** How long a stopped turn may take to wind down before its process is closed anyway. */
const INTERRUPT_GRACE_MS = 15_000;
/** `session/stop` flushes the session to disk; it is bounded so a wedged server cannot hold the turn. */
const SESSION_STOP_TIMEOUT_MS = 10_000;

function failureResult(start: StartFailure): ProviderResult {
  return {
    isError: true,
    failure: start.failure,
    errors: [start.failure.evidence],
    ...(start.sessionNotFound ? { sessionNotFound: true } : {}),
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([
    promise,
    new Promise<undefined>(resolve => setTimeout(resolve, ms).unref()),
  ]);
}

/** A single-consumer queue the RPC callbacks push into and the turn's generator drains. */
class EventQueue {
  private items: ProviderEvent[] = [];
  private waiter: (() => void) | undefined;
  push(...events: ProviderEvent[]): void {
    this.items.push(...events);
    this.wake();
  }
  wake(): void {
    this.waiter?.();
    this.waiter = undefined;
  }
  drain(): ProviderEvent[] {
    const items = this.items;
    this.items = [];
    return items;
  }
  wait(): Promise<void> {
    return this.items.length > 0
      ? Promise.resolve()
      : new Promise(resolve => (this.waiter = resolve));
  }
}

interface ModelInfo {
  alias: string;
  thinkingLevels: readonly string[];
  costBudgetAvailable: boolean;
}

async function readModels(
  server: VibeAppServer,
  cwd: string
): Promise<{ models: ModelInfo[]; active?: string }> {
  const parsed = configReadSchema.safeParse(await server.request('config/read', { cwd }));
  if (!parsed.success)
    throw new VibeProtocolError('vibe-app-server answered config/read with an unknown shape');
  const config = parsed.data.config;
  const active =
    typeof config.activeModel === 'object' && config.activeModel !== null
      ? (config.activeModel as Record<string, unknown>).alias
      : undefined;
  return {
    models: config.models.map(model => ({
      alias: model.alias,
      thinkingLevels: model.thinkingLevels ?? [],
      costBudgetAvailable: model.costBudgetAvailable === true,
    })),
    ...(typeof active === 'string' ? { active } : {}),
  };
}

/** The node's effort as a level the model lists, or undefined with a reason to warn. */
function resolveEffort(
  requested: EffortRung,
  model: ModelInfo | undefined
): { level: string } | { warning: string } {
  if (!model) return { warning: `vibe has no model to apply effort '${requested}' to` };
  const offered = VIBE_EFFORTS.filter(level => model.thinkingLevels.includes(level));
  const level = clampEffort(requested, offered);
  return level
    ? { level }
    : { warning: `vibe model '${model.alias}' lists no thinking level for effort '${requested}'` };
}

export class VibeProvider implements IAgentProvider {
  getType(): string {
    return VIBE_PROVIDER_ID;
  }

  getCapabilities(): ProviderCapabilities {
    return VIBE_CAPABILITIES;
  }

  async *sendQuery(
    prompt: string,
    cwd: string,
    resumeSessionId?: string,
    options: SendQueryOptions = {}
  ): AsyncGenerator<MessageChunk> {
    // Stopped before it began: start nothing, and report nothing.
    if (options.abortSignal?.aborted) return;
    let config: VibeConfig;
    try {
      config = parseVibeConfig(options.assistantConfig);
    } catch (error) {
      if (!(error instanceof InvalidProviderRunConfigError)) throw error;
      const evidence = `assistants.vibe.${error.fieldPath}: ${error.message}`;
      yield {
        type: 'result',
        ...failureResult({ failure: { class: 'misconfigured', evidence } }),
      };
      yield { type: 'settled' };
      return;
    }
    const nodeConfig = options.nodeConfig ?? {};
    const queue = new EventQueue();
    const hooks = new HookController(
      {
        ...(nodeConfig.allowed_tools ? { allowedTools: nodeConfig.allowed_tools } : {}),
        ...(nodeConfig.denied_tools ? { deniedTools: nodeConfig.denied_tools } : {}),
      },
      (nodeConfig.hooks ?? {}) as NodeHooks,
      event => queue.push(event),
      { resumed: resumeSessionId !== undefined }
    );
    for (const event of hooks.unsupportedEvents()) {
      yield {
        type: 'warning',
        code: 'vibe.hook_event_unsupported',
        message: `vibe has no hook point for workflow hook event '${event}'; it was not applied`,
      };
    }

    const env = buildProviderSubprocessEnv(options);
    let projector: TurnProjector | undefined;
    let streamError: Error | undefined;
    let closed = false;
    let connection: Connection | undefined;
    const cancelled = { value: false };

    try {
      const binary = resolveAppServerBinary(config.vibeAppServerPath, env);
      connection = await connect({
        binary,
        cwd,
        env,
        hooks: hooks.definitions(),
        optionalHooks: [MODEL_CALL_USAGE_HOOK_ID],
        onServerRequest: async (method, params) => {
          if (method === 'hooks/invoke') return hooks.answer(hookInvokeSchema.parse(params));
          throw new UnsupportedServerRequest(method);
        },
        onNotification: (method, params) => {
          if (!projector) return;
          try {
            queue.push(...projector.handle(method, params));
            if (projector.completed) queue.wake();
          } catch (error) {
            // A frame this provider cannot read is version drift between it and vibe.
            streamError =
              error instanceof VibeProtocolError
                ? error
                : new VibeProtocolError(
                    `vibe-app-server sent ${method} in a shape this provider cannot read: ${error instanceof Error ? error.message : String(error)}`
                  );
            queue.wake();
          }
        },
        onClosed: () => {
          closed = true;
          queue.wake();
        },
      });
    } catch (error) {
      yield { type: 'result', ...failureResult(classifyStartError(error)) };
      yield { type: 'settled' };
      return;
    }
    const server = connection.server;
    let sessionId: string | undefined;
    let released = false;
    // Stop the session so vibe saves it, then end the process. It runs before every terminal
    // chunk: a caller that resumes right after `settled` must find the session on disk.
    const release = async () => {
      if (released) return;
      released = true;
      if (sessionId !== undefined && !closed)
        await withTimeout(
          server.request('session/stop', { sessionId }).catch(() => undefined),
          SESSION_STOP_TIMEOUT_MS
        );
      await server.close();
    };
    const failed = async function* (error: unknown): AsyncGenerator<MessageChunk> {
      await release();
      yield {
        type: 'result',
        ...failureResult(classifyStartError(error)),
        ...(sessionId !== undefined ? { sessionId } : {}),
      };
      yield { type: 'settled' };
    };

    try {
      let turnId: string;
      try {
        const model = options.model ?? config.model;
        const effort = isEffortRung(nodeConfig.effort) ? nodeConfig.effort : undefined;
        const budget = options.maxBudgetUsd;
        const catalog =
          effort !== undefined || budget !== undefined ? await readModels(server, cwd) : undefined;
        const target = catalog?.models.find(entry => entry.alias === (model ?? catalog.active));
        let reasoningEffort: string | undefined;
        if (effort) {
          const resolved = resolveEffort(effort, target);
          if ('level' in resolved) reasoningEffort = resolved.level;
          else
            yield { type: 'warning', code: 'vibe.effort_unsupported', message: resolved.warning };
        }
        // Vibe reads a model without prices as free, so its `maxPrice` would never stop it.
        // Refuse before any spend instead of running a capped node uncapped. A model vibe does
        // not know is left to `session/start`, which names it.
        if (budget !== undefined && target !== undefined && !target.costBudgetAvailable) {
          await release();
          yield {
            type: 'result',
            ...failureResult({
              failure: {
                class: 'misconfigured',
                evidence: `vibe model '${target.alias}' has no prices configured, so the spend limit of $${String(budget)} cannot be enforced; set input_price and output_price for it in ~/.vibe/config.toml`,
              },
            }),
          };
          yield { type: 'settled' };
          return;
        }
        const systemPrompt =
          options.systemPrompt !== undefined
            ? systemPromptText(options.systemPrompt)
            : // Vibe can replace its product prompt but not extend it; the contract has a
              // provider that cannot extend its prompt use the appended text as the prompt.
              options.appendSystemPrompt;
        const agentConfig = {
          cwd,
          headless: true,
          todoPlan: false,
          trustWorkspace: config.trustWorkspace ?? true,
          ...(config.approvalPolicy ? { approvalPolicy: config.approvalPolicy } : {}),
          ...(config.agent ? { agent: config.agent } : {}),
          ...(systemPrompt?.trim() ? { systemPrompt } : {}),
          ...(budget !== undefined ? { maxPrice: budget } : {}),
        };
        let raw: unknown;
        if (resumeSessionId !== undefined) {
          // A turn an earlier process left running would otherwise carry on ahead of this one.
          raw = await server.request('session/resume', {
            sessionId: resumeSessionId,
            interruptLeftTurn: true,
            agentConfig,
          });
          sessionId = resumeSessionId;
          if (model !== undefined || reasoningEffort !== undefined) {
            await server.request('config/model/write', {
              sessionId,
              ...(model !== undefined ? { modelAlias: model } : {}),
              ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
              sessionOnly: true,
            });
          }
        } else {
          raw = await server.request('session/start', {
            sessionId: randomUUID(),
            // Keep the user's default model: an Archon run never rewrites vibe's config.
            sessionOnly: true,
            ...(model !== undefined ? { model } : {}),
            ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
            agentConfig,
          });
        }
        const opened = sessionOpenResultSchema.safeParse(raw);
        if (!opened.success)
          throw new VibeProtocolError('vibe-app-server opened the session with an unknown shape');
        const session = opened.data.state.session;
        sessionId = session.id;
        projector = new TurnProjector(sessionId, session);
        yield { type: 'session', sessionId };

        // The caller may have stopped the run while the session opened: start no turn.
        if (options.abortSignal?.aborted) {
          await release();
          return;
        }
        const text = options.outputFormat
          ? withSchemaInstructions(prompt, options.outputFormat.schema)
          : prompt;
        const started = turnStartResultSchema.safeParse(
          await server.request('turn/start', { sessionId, message: [{ type: 'text', text }] })
        );
        if (!started.success)
          throw new VibeProtocolError('vibe-app-server started the turn with an unknown shape');
        turnId = started.data.turn.id;
        projector.adoptTurn(turnId);
      } catch (error) {
        yield* failed(error);
        return;
      }
      const openSessionId = sessionId as string;

      // After an interrupt, wait for vibe to end the turn, but no longer than the grace period.
      let interruptDeadline = Number.POSITIVE_INFINITY;
      const interrupt = () => {
        cancelled.value = true;
        interruptDeadline = Date.now() + INTERRUPT_GRACE_MS;
        server
          .request('turn/interrupt', { sessionId: openSessionId, expectedTurnId: turnId })
          .catch(() => {
            // The turn may already have ended; closing the process below stops it either way.
          });
        setTimeout(() => queue.wake(), INTERRUPT_GRACE_MS).unref();
        queue.wake();
      };
      // An abort during `turn/start` fired before the listener existed.
      if (options.abortSignal?.aborted) interrupt();
      else options.abortSignal?.addEventListener('abort', interrupt, { once: true });
      let turnOver = false;
      if (options.turnMessages) {
        void this.steer(server, openSessionId, turnId, options.turnMessages, queue, () => turnOver);
      }

      // Stream until vibe reports the turn's end, the connection ends, or an interrupt times out.
      while (true) {
        for (const event of queue.drain()) yield event;
        if (projector.completed || streamError || closed || Date.now() >= interruptDeadline) break;
        await queue.wait();
      }
      turnOver = true;
      options.abortSignal?.removeEventListener('abort', interrupt);
      for (const event of queue.drain()) yield event;
      for (const event of projector.closeOpenTools()) yield event;
      await release();
      // Cancellation reports no result and never settles: the caller stopped the turn.
      if (cancelled.value) return;

      let result: ProviderResult;
      if (streamError) {
        result = { ...failureResult(classifyStartError(streamError)), sessionId: openSessionId };
      } else if (projector.completed) {
        result = projector.result(projector.completed);
        // Per-model-call usage evidence, when vibe reported any and the turn has totals.
        const modelCalls = hooks.modelCallUsage();
        if (modelCalls && result.tokens) result.tokens = { ...result.tokens, ...modelCalls };
        if (options.outputFormat && !result.isError && result.text) {
          const parsed = parseStructuredReply(result.text);
          if (parsed.ok) result.structuredOutput = parsed.value;
        }
      } else {
        result = {
          ...failureResult({
            failure: { class: 'transient', evidence: 'vibe-app-server exited during the turn' },
          }),
          sessionId: openSessionId,
        };
      }
      yield { type: 'result', ...result };
      yield { type: 'settled' };
    } finally {
      // A caller that stops reading the stream early still ends the process.
      await release();
    }
  }

  /** Delivers engine texts into the running turn; it stops reading once the turn is over. */
  private async steer(
    server: VibeAppServer,
    sessionId: string,
    turnId: string,
    messages: AsyncIterable<string>,
    queue: EventQueue,
    turnOver: () => boolean
  ): Promise<void> {
    for await (const text of messages) {
      if (turnOver()) return;
      try {
        await server.request('turn/steer', {
          sessionId,
          expectedTurnId: turnId,
          message: [{ type: 'text', text }],
        });
      } catch (error) {
        if (turnOver()) return;
        queue.push({
          type: 'warning',
          code: TURN_MESSAGE_REFUSED_WARNING_CODE,
          message: error instanceof Error ? error.message : 'vibe refused the message',
        });
      }
    }
  }

  async checkCredential(
    request: Parameters<IAgentProvider['checkCredential']>[0]
  ): Promise<CredentialStatus> {
    let connection: Connection | undefined;
    try {
      const config = parseVibeConfig(request.assistantConfig, 'install');
      const env = buildProviderSubprocessEnv({ env: request.env });
      connection = await connect({
        binary: resolveAppServerBinary(config.vibeAppServerPath, env),
        cwd: request.cwd ?? process.cwd(),
        env,
      });
      // `setup/status` reads vibe's own credential store; it starts no session and spends nothing.
      const status = setupStatusSchema.parse(await connection.server.request('setup/status', {}));
      const signedIn = status.hasApiKey === true || Boolean(status.activeCredentialSource);
      return signedIn
        ? { state: 'usable', source: 'native' }
        : { state: 'not_connected', source: 'native' };
    } catch (error) {
      return {
        state: 'check_failed',
        source: 'native',
        evidence: classifyStartError(error).failure.evidence,
      };
    } finally {
      await connection?.server.close();
    }
  }

  async listModels(
    request: Parameters<IAgentProvider['listModels']>[0]
  ): Promise<ProviderModelCatalog> {
    // Vibe signs in by itself; a user's connected credentials never reach it.
    if (request.scope === 'user') return { state: 'not_connected' };
    let connection: Connection | undefined;
    try {
      const config = parseVibeConfig(request.assistantConfig, 'install');
      const env = buildProviderSubprocessEnv({ env: request.env });
      connection = await connect({
        binary: resolveAppServerBinary(config.vibeAppServerPath, env),
        cwd: process.cwd(),
        env,
      });
      const parsed = configReadSchema.parse(await connection.server.request('config/read', {}));
      const models = parsed.config.models
        .filter(model => model.missingApiKey == null)
        .map(model => ({
          id: model.alias,
          label: model.displayName ?? model.alias,
          ...(model.thinkingLevels?.length ? { reasoningLevels: model.thinkingLevels } : {}),
        }));
      return models.length > 0 ? { state: 'models', models } : { state: 'not_connected' };
    } catch (error) {
      return { state: 'failed', reason: classifyStartError(error).failure.evidence };
    } finally {
      await connection?.server.close();
    }
  }

  async diagnose(
    request: Parameters<NonNullable<IAgentProvider['diagnose']>>[0]
  ): Promise<ProviderDiagnostics> {
    const checks: ProviderDiagnostics['checks'] = [];
    let config: VibeConfig;
    try {
      config = parseVibeConfig(request.assistantConfig, 'install');
    } catch (error) {
      if (!(error instanceof InvalidProviderRunConfigError)) throw error;
      checks.push({
        id: 'vibe.config',
        label: 'Settings',
        status: 'fail',
        message: `assistants.vibe.${error.fieldPath}: ${error.message}`,
        remedy: 'Fix the key under assistants.vibe in .archon/config.yaml.',
      });
      return { checks };
    }
    let connection: Connection | undefined;
    try {
      const binary = resolveAppServerBinary(config.vibeAppServerPath, process.env);
      connection = await connect({ binary, cwd: process.cwd(), env: process.env });
      checks.push({
        id: 'vibe.app_server',
        label: 'vibe-app-server',
        status: 'ok',
        message: `${binary} ${connection.vibeVersion}, protocol ${String(VIBE_APP_SERVER_PROTOCOL_VERSION)}`,
      });
    } catch (error) {
      checks.push({
        id: 'vibe.app_server',
        label: 'vibe-app-server',
        status: 'fail',
        message: classifyStartError(error).failure.evidence,
        remedy:
          error instanceof VibeProtocolError
            ? 'Update Mistral Vibe (uv tool upgrade mistral-vibe) or this plugin so their protocol versions match.'
            : 'Install Mistral Vibe (uv tool install mistral-vibe), or set assistants.vibe.vibeAppServerPath.',
      });
      return { checks };
    }
    try {
      const model = request.model ?? config.model;
      if (model !== undefined) {
        const { models } = await readModels(connection.server, process.cwd());
        const known = models.some(entry => entry.alias === model);
        checks.push({
          id: 'vibe.model',
          label: 'Model',
          status: known ? 'ok' : 'fail',
          message: known ? `vibe offers '${model}'` : `vibe has no model '${model}'`,
          ...(known
            ? {}
            : { remedy: 'Pick a model from `vibe` /model, or add it to ~/.vibe/config.toml.' }),
        });
      }
    } catch (error) {
      checks.push({
        id: 'vibe.model',
        label: 'Model',
        status: 'fail',
        message: classifyStartError(error).failure.evidence,
      });
    } finally {
      await connection.server.close();
    }
    return { checks };
  }
}
