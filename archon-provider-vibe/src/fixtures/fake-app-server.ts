#!/usr/bin/env bun
// A scripted stand-in for `vibe-app-server`, for tests. It speaks the frames recorded from
// vibe 3.2.7 (newline-delimited JSON-RPC, camelCase, history entries patched to completion)
// and picks a scenario from the turn's prompt:
//
//   "hello"        a reasoning entry and a streamed reply
//   "tool"         two tool calls: one asks the client's pre_tool hook, one is interrupted
//   "auth-fail"    the turn fails with vibe's `invalid_api_key` code
//   "rate-limit"   the turn fails with `backend_error` and HTTP 429
//   "price-limit"  the turn is interrupted by vibe's price budget
//   "json"         the reply is a JSON object
//   "slow"         the turn runs until `turn/interrupt`
//   "drift"        a history entry arrives in a shape the provider cannot read
//   "die"          the process exits in the middle of the turn
//
// Sessions persist across processes in FAKE_VIBE_HOME, as vibe's do under ~/.vibe.
// FAKE_VIBE_REJECT_POST_LLM=1 makes `initialize` refuse a `post_llm` hook definition, as a
// vibe that predates `post_llm` client hooks does.
// biome-ignore-all lint/suspicious/noExplicitAny: the fixture reads JSON-RPC frames it does not type.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const home = process.env.FAKE_VIBE_HOME ?? '/tmp/fake-vibe-home';
mkdirSync(home, { recursive: true });
const sessionsFile = join(home, 'sessions.json');
type Usage = { inputTokens: number; outputTokens: number };
const savedSessions = (): Record<string, Usage> =>
  existsSync(sessionsFile) ? JSON.parse(readFileSync(sessionsFile, 'utf8')) : {};
// Like vibe, a session reaches disk only when `session/stop` flushes it.
const openSessions = new Map<string, Usage>();

let registeredHooks: string[] = [];
let nextServerId = 1;
let eventId = 0;
let interruptTurn: (() => void) | undefined;
const serverRequests = new Map<number, (result: unknown) => void>();

function send(message: object): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
}
function notify(method: string, params: object): void {
  eventId += 1;
  send({ method, params: { eventId, emittedAt: Date.now(), ...params } });
}
function askClient(method: string, params: object): Promise<any> {
  const id = nextServerId++;
  return new Promise(resolve => {
    serverRequests.set(id, resolve);
    send({ id, method, params });
  });
}

function entry(sessionId: string, turnId: string, fields: object) {
  return {
    sessionId,
    turnId,
    inputEntryId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    generationStatus: 'in_progress',
    relatedEntryId: null,
    ...fields,
  };
}
const committed = [
  { op: 'replace', path: '/generationStatus', value: 'completed' },
  { op: 'replace', path: '/outcome', value: { type: 'committed' } },
];

async function reply(sessionId: string, turnId: string, id: string, text: string): Promise<void> {
  const [head, tail] = [
    text.slice(0, Math.ceil(text.length / 2)),
    text.slice(Math.ceil(text.length / 2)),
  ];
  notify('history/entryAdded', {
    sessionId,
    turnId,
    entry: entry(sessionId, turnId, {
      id,
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: head }],
      source: 'harness',
      outcome: null,
    }),
  });
  if (tail)
    notify('history/entryUpdated', {
      sessionId,
      turnId,
      entryId: id,
      patch: [{ op: 'append', path: '/content/0/text', value: tail }],
    });
  notify('history/entryUpdated', { sessionId, turnId, entryId: id, patch: committed });
  // Like vibe, the response is followed by a `post_llm` hook invocation carrying the
  // call's usage. Its counts match the session total `complete()` adds for the turn.
  if (registeredHooks.includes('archon.post_llm')) {
    await askClient('hooks/invoke', {
      hookId: 'archon.post_llm',
      hookType: 'post_llm',
      sessionId,
      turnId,
      cwd: process.cwd(),
      input: {
        responseText: text,
        toolCalls: [],
        finishReason: 'stop',
        usage: {
          input_tokens: 100,
          output_tokens: 10,
          total_tokens: 110,
          cached_input_tokens: 40,
          cache_write_tokens: 0,
        },
      },
    });
  }
}

async function effect(
  sessionId: string,
  turnId: string,
  id: string,
  command: string,
  ask: boolean
): Promise<void> {
  const toolName = 'file_system.bash';
  let denied: string | undefined;
  if (ask && registeredHooks.includes('archon.pre_tool')) {
    const answer = await askClient('hooks/invoke', {
      hookId: 'archon.pre_tool',
      hookType: 'pre_tool',
      sessionId,
      turnId,
      cwd: process.cwd(),
      input: { toolName, toolCallId: id, toolInput: { command } },
    });
    if (answer?.decision === 'deny') denied = answer.reason ?? 'denied';
  }
  const detail = {
    toolName,
    display: { summary: `bash: ${command}` },
    kind: 'shell',
    input: { command },
  };
  if (denied !== undefined) {
    notify('history/entryAdded', {
      sessionId,
      turnId,
      entry: entry(sessionId, turnId, {
        id,
        type: 'effect',
        title: toolName,
        detail,
        generationStatus: 'completed',
        state: { status: 'skipped', reason: denied, display: {} },
      }),
    });
    return;
  }
  notify('history/entryAdded', {
    sessionId,
    turnId,
    entry: entry(sessionId, turnId, {
      id,
      type: 'effect',
      title: toolName,
      detail,
      state: { status: 'running', outputText: '' },
    }),
  });
  notify('history/entryUpdated', {
    sessionId,
    turnId,
    entryId: id,
    patch: [{ op: 'append', path: '/state/outputText', value: 'ok\n' }],
  });
  notify('history/entryUpdated', {
    sessionId,
    turnId,
    entryId: id,
    patch: [
      { op: 'replace', path: '/generationStatus', value: 'completed' },
      {
        op: 'replace',
        path: '/state',
        value: {
          status: 'completed',
          outputText: 'ok\n',
          output: { stdout: 'ok\n' },
          display: { success: true },
        },
      },
    ],
  });
}

async function runTurn(sessionId: string, turnId: string, prompt: string): Promise<void> {
  const turn = {
    id: turnId,
    sessionId,
    status: 'in_progress',
    startedAt: Date.now(),
    completedAt: null,
    error: null,
    stopReason: null,
    retryable: false,
  };
  notify('turn/started', { sessionId, turn });
  notify('session/updated', {
    sessionId,
    patch: [{ op: 'replace', path: '/model', value: 'fake-model' }],
  });
  const complete = (fields: object) => {
    const usage = openSessions.get(sessionId) ?? { inputTokens: 0, outputTokens: 0 };
    const next = { inputTokens: usage.inputTokens + 100, outputTokens: usage.outputTokens + 10 };
    openSessions.set(sessionId, next);
    notify('session/updated', {
      sessionId,
      patch: [
        {
          op: 'replace',
          path: '/tokenUsage',
          value: {
            ...next,
            totalTokens: next.inputTokens + next.outputTokens,
            cachedInputTokens: 40,
          },
        },
      ],
    });
    notify('turn/completed', { sessionId, turn: { ...turn, completedAt: Date.now(), ...fields } });
  };

  if (prompt.includes('auth-fail')) {
    return complete({
      status: 'failed',
      error: {
        message: 'HTTP 401 Unauthorized',
        code: 'invalid_api_key',
        details: { httpStatus: 401 },
      },
    });
  }
  if (prompt.includes('rate-limit')) {
    return complete({
      status: 'failed',
      error: {
        message: 'HTTP 429 Too Many Requests',
        code: 'backend_error',
        details: { httpStatus: 429 },
      },
    });
  }
  if (prompt.includes('price-limit')) {
    return complete({ status: 'interrupted', budgetStopReason: 'price_limit' });
  }
  if (prompt.includes('drift')) {
    // An entry without the `id` every history entry carries.
    return notify('history/entryAdded', { sessionId, turnId, entry: { type: 'message' } });
  }
  if (prompt.includes('die')) process.exit(3);
  if (prompt.includes('slow')) {
    await new Promise<void>(resolve => (interruptTurn = resolve));
    return complete({ status: 'interrupted' });
  }
  notify('history/entryAdded', {
    sessionId,
    turnId,
    entry: entry(sessionId, turnId, {
      id: `reasoning-${turnId}`,
      type: 'reasoning',
      text: 'Thinking',
      summary: [],
      outcome: null,
    }),
  });
  notify('history/entryUpdated', {
    sessionId,
    turnId,
    entryId: `reasoning-${turnId}`,
    patch: [{ op: 'append', path: '/text', value: ' it over.' }, ...committed],
  });
  if (prompt.includes('tool')) {
    await effect(sessionId, turnId, `effect-a-${turnId}`, 'echo ok', true);
    notify('history/entryAdded', {
      sessionId,
      turnId,
      entry: entry(sessionId, turnId, {
        id: `effect-b-${turnId}`,
        type: 'effect',
        title: 'file_system.bash',
        detail: { toolName: 'file_system.bash', input: { command: 'sleep 9' } },
        state: { status: 'running' },
      }),
    });
    notify('history/entryUpdated', {
      sessionId,
      turnId,
      entryId: `effect-b-${turnId}`,
      patch: [
        {
          op: 'replace',
          path: '/state',
          value: { status: 'cancelled', reason: 'client interrupt' },
        },
      ],
    });
  }
  await reply(
    sessionId,
    turnId,
    `assistant-${turnId}`,
    prompt.includes('json') ? '{"answer": 42}' : 'Hello from fake vibe.'
  );
  complete({ status: 'completed' });
}

async function handle(id: unknown, method: string, params: any): Promise<void> {
  const ok = (result: unknown) => send({ id, result });
  const fail = (code: string, message: string, data?: unknown) =>
    send({ id, error: { code, message, ...(data ? { data } : {}) } });
  switch (method) {
    case 'initialize': {
      const defs: { id: string; type?: string }[] =
        params?.capabilities?.clientHookDefinitions ?? [];
      if (process.env.FAKE_VIBE_REJECT_POST_LLM && defs.some(def => def.type === 'post_llm')) {
        return fail('invalid_params', 'Input should be a valid hook type');
      }
      registeredHooks = process.env.FAKE_VIBE_DROP_HOOKS ? [] : defs.map(def => def.id);
      return ok({
        serverInfo: { name: 'vibe-app-server', version: '3.2.7-fake' },
        protocolVersion: Number(process.env.FAKE_VIBE_PROTOCOL ?? 1),
        processId: process.pid,
        ...(registeredHooks.length ? { registeredClientHooks: registeredHooks } : {}),
      });
    }
    case 'setup/status':
      return ok({
        hasApiKey: process.env.FAKE_VIBE_SIGNED_OUT ? false : true,
        activeCredentialSource: null,
      });
    case 'config/read':
      return ok({
        config: {
          activeModel: { alias: 'fake-model' },
          models: [
            {
              alias: 'fake-model',
              displayName: 'Fake Model',
              thinkingLevels: ['low', 'high'],
              costBudgetAvailable: true,
            },
            {
              alias: 'free-model',
              displayName: 'Free Model',
              thinkingLevels: [],
              costBudgetAvailable: false,
            },
          ],
        },
      });
    case 'session/start': {
      if (params.model && !['fake-model', 'free-model'].includes(params.model)) {
        return fail('invalid_params', `Unknown model: ${params.model}`);
      }
      openSessions.set(params.sessionId, { inputTokens: 0, outputTokens: 0 });
      return ok({
        lastEventId: 0,
        state: {
          format: 'vibe.public-session-state/v1',
          eventId: 0,
          session: { id: params.sessionId, model: null, tokenUsage: null },
        },
      });
    }
    case 'session/resume': {
      const usage = savedSessions()[params.sessionId];
      if (usage) openSessions.set(params.sessionId, usage);
      if (!usage)
        return fail('not_found', `Session not found: ${params.sessionId}`, {
          harnessCode: 'session_not_found',
        });
      return ok({
        lastEventId: eventId,
        state: {
          session: {
            id: params.sessionId,
            model: 'fake-model',
            tokenUsage: {
              ...usage,
              totalTokens: usage.inputTokens + usage.outputTokens,
              cachedInputTokens: 0,
            },
          },
        },
      });
    }
    case 'config/model/write':
      return ok({});
    case 'turn/start': {
      const turnId = `turn-${Math.random().toString(16).slice(2)}`;
      const prompt = params.message?.[0]?.text ?? '';
      ok({
        lastEventId: eventId,
        turn: {
          id: turnId,
          sessionId: params.sessionId,
          status: 'in_progress',
          startedAt: Date.now(),
        },
      });
      void runTurn(params.sessionId, turnId, prompt);
      return;
    }
    case 'turn/steer':
      appendFileSync(join(home, 'steered.log'), `${params.message?.[0]?.text ?? ''}\n`);
      return ok({ accepted: true, lastEventId: eventId, turnId: params.expectedTurnId });
    case 'turn/interrupt':
      interruptTurn?.();
      return ok({ accepted: true, lastEventId: eventId });
    case 'session/stop': {
      const usage = openSessions.get(params.sessionId);
      if (usage)
        writeFileSync(
          sessionsFile,
          JSON.stringify({ ...savedSessions(), [params.sessionId]: usage })
        );
      return ok({});
    }
    default:
      return send({ id, error: { code: -32601, message: `unknown method ${method}` } });
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (data: string) => {
  buffer += data;
  let newline = buffer.indexOf('\n');
  while (newline >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf('\n');
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.method === undefined) {
      serverRequests.get(message.id)?.(message.result);
      serverRequests.delete(message.id);
    } else if (message.id !== undefined) {
      void handle(message.id, message.method, message.params);
    }
  }
});
process.stdin.on('end', () => process.exit(0));
