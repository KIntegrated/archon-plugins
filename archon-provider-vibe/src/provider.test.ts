import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MessageChunk, SendQueryOptions } from '@archon/provider-contract';
import { runProviderConformance } from '@archon/provider-contract/conformance';
import { VibeProvider } from './provider';

const FAKE = join(import.meta.dir, 'fixtures', 'fake-app-server.ts');
const home = mkdtempSync(join(tmpdir(), 'fake-vibe-'));
afterAll(() => rmSync(home, { recursive: true, force: true }));

const provider = new VibeProvider();

function options(extra: SendQueryOptions = {}, env: Record<string, string> = {}): SendQueryOptions {
  return {
    ...extra,
    assistantConfig: { vibeAppServerPath: FAKE, ...extra.assistantConfig },
    env: { FAKE_VIBE_HOME: home, ...env },
  };
}

function turn(
  prompt: string,
  extra: SendQueryOptions = {},
  resume?: string,
  env?: Record<string, string>
) {
  return provider.sendQuery(prompt, home, resume, options(extra, env));
}

async function collect(stream: AsyncIterable<MessageChunk>): Promise<MessageChunk[]> {
  const chunks: MessageChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

function resultOf(chunks: readonly MessageChunk[]) {
  const result = chunks.find(chunk => chunk.type === 'result');
  if (result?.type !== 'result') throw new Error('no result');
  return result;
}

describe('VibeProvider against a scripted vibe-app-server', () => {
  test('meets the provider contract', async () => {
    const violations = await runProviderConformance({
      capabilities: provider.getCapabilities(),
      turns: [
        { name: 'reply', run: () => turn('hello') },
        {
          name: 'structured output',
          run: () =>
            turn('json', { outputFormat: { type: 'json_schema', schema: { type: 'object' } } }),
        },
      ],
      toolTurn: { name: 'two tool calls, one interrupted', run: () => turn('tool') },
      failureCases: [
        { name: 'auth', expected: 'auth', evidence: 'HTTP 401', run: () => turn('auth-fail') },
        {
          name: 'rate limit',
          expected: 'rate_limited',
          evidence: 'HTTP 429',
          run: () => turn('rate-limit'),
        },
        {
          name: 'price budget',
          expected: 'budget_exceeded',
          evidence: 'price_limit',
          run: () => turn('price-limit'),
        },
        {
          name: 'unknown model',
          expected: 'misconfigured',
          evidence: 'Unknown model: nope',
          run: () => turn('hello', { model: 'nope' }),
        },
        {
          name: 'protocol drift',
          expected: 'misconfigured',
          evidence: 'speaks protocol 2',
          run: () => turn('hello', {}, undefined, { FAKE_VIBE_PROTOCOL: '2' }),
        },
        {
          name: 'hooks not registered',
          expected: 'misconfigured',
          evidence: 'did not register',
          run: () =>
            turn('tool', { nodeConfig: { denied_tools: ['bash'] } }, undefined, {
              FAKE_VIBE_DROP_HOOKS: '1',
            }),
        },
        {
          name: 'missing binary',
          expected: 'misconfigured',
          evidence: 'ENOENT',
          run: () =>
            turn('hello', { assistantConfig: { vibeAppServerPath: join(home, 'no-such-binary') } }),
        },
      ],
    });
    expect(violations).toEqual([]);
  }, 60_000);

  test('a denied tool closes as a refusal carrying the policy reason', async () => {
    const chunks = await collect(turn('tool', { nodeConfig: { denied_tools: ['bash'] } }));
    const refused = chunks.find(chunk => chunk.type === 'tool_call_update' && chunk.refused);
    expect(refused).toMatchObject({
      status: 'failed',
      refused: true,
      output: "Tool 'file_system.bash' is denied by the Archon workflow's denied_tools.",
    });
  });

  test('allowed_tools admits only the tools it names', async () => {
    const chunks = await collect(turn('tool', { nodeConfig: { allowed_tools: ['read_file'] } }));
    expect(chunks.some(chunk => chunk.type === 'tool_call_update' && chunk.refused)).toBe(true);
    const allowed = await collect(
      turn('tool', { nodeConfig: { allowed_tools: ['bash(echo *)'] } })
    );
    expect(allowed.some(chunk => chunk.type === 'tool_call_update' && chunk.refused)).toBe(false);
  });

  test('a reply streams reasoning and text, and the result reports usage and model', async () => {
    const chunks = await collect(turn('hello'));
    expect(chunks.map(chunk => chunk.type)).toEqual([
      'session',
      'agent_thought_chunk',
      'agent_message_chunk',
      'result',
      'settled',
    ]);
    expect(chunks[1]).toEqual({ type: 'agent_thought_chunk', text: 'Thinking it over.' });
    expect(chunks[2]).toEqual({ type: 'agent_message_chunk', text: 'Hello from fake vibe.' });
    expect(resultOf(chunks)).toMatchObject({
      text: 'Hello from fake vibe.',
      stopReason: 'end_turn',
      tokens: { input: 100, output: 10, cacheRead: 40 },
      resolvedModel: { id: 'fake-model' },
    });
  });

  test('the result carries per-model-call usage evidence', async () => {
    const result = resultOf(await collect(turn('hello')));
    expect(result.tokens).toMatchObject({
      input: 100,
      output: 10,
      cacheRead: 40,
      calls: [{ input: 100, output: 10, cacheRead: 40, cacheWrite: 0 }],
      callsPartial: true,
    });
  });

  test('a vibe that predates post_llm hooks still runs, without the call breakdown', async () => {
    const result = resultOf(
      await collect(turn('hello', {}, undefined, { FAKE_VIBE_REJECT_POST_LLM: '1' }))
    );
    expect(result.isError).toBeUndefined();
    expect(result.tokens).toMatchObject({ input: 100, output: 10 });
    expect(result.tokens?.calls).toBeUndefined();
  });

  test('a resumed turn reports its own usage, not the session total', async () => {
    const first = resultOf(await collect(turn('hello')));
    const second = await collect(turn('hello', {}, first.sessionId));
    expect(second[0]).toEqual({ type: 'session', sessionId: first.sessionId as string });
    expect(resultOf(second).tokens).toMatchObject({ input: 100, output: 10 });
  });

  test('a resume target vibe does not have reports sessionNotFound', async () => {
    const result = resultOf(
      await collect(turn('hello', {}, '00000000-0000-4000-8000-0000000000ff'))
    );
    expect(result).toMatchObject({
      isError: true,
      sessionNotFound: true,
      failure: { class: 'unknown' },
    });
  });

  test('a structured reply is parsed', async () => {
    const result = resultOf(
      await collect(
        turn('json', { outputFormat: { type: 'json_schema', schema: { type: 'object' } } })
      )
    );
    expect(result.structuredOutput).toEqual({ answer: 42 });
  });

  test('a spend limit on a model without prices fails before any turn starts', async () => {
    const chunks = await collect(
      turn('hello', { maxBudgetUsd: 1, assistantConfig: { model: 'free-model' } })
    );
    expect(chunks.map(chunk => chunk.type)).toEqual(['result', 'settled']);
    expect(resultOf(chunks).failure).toMatchObject({ class: 'misconfigured' });
  });

  test('an unknown setting fails clearly instead of being dropped', async () => {
    const result = resultOf(await collect(turn('hello', { assistantConfig: { modle: 'x' } })));
    expect(result.failure).toEqual({
      class: 'misconfigured',
      evidence: 'assistants.vibe.modle: unknown provider setting',
    });
  });

  test('cancellation interrupts the turn and reports neither a result nor settlement', async () => {
    const abort = new AbortController();
    const chunks: MessageChunk[] = [];
    for await (const chunk of turn('slow', { abortSignal: abort.signal })) {
      chunks.push(chunk);
      if (chunk.type === 'session') abort.abort();
    }
    expect(chunks.map(chunk => chunk.type)).toEqual(['session']);
  });

  test('cancelling a running turn interrupts it in vibe and stops the process', async () => {
    const abort = new AbortController();
    const chunks: MessageChunk[] = [];
    for await (const chunk of turn('slow', { abortSignal: abort.signal })) {
      chunks.push(chunk);
      if (chunk.type === 'session') setTimeout(() => abort.abort(), 200);
    }
    expect(chunks.map(chunk => chunk.type)).toEqual(['session']);
    const running = Bun.spawnSync(['pgrep', '-f', FAKE]).stdout.toString().trim();
    expect(running).toBe('');
  });

  test('a cancelled session is saved, so the next turn resumes it', async () => {
    const abort = new AbortController();
    let sessionId: string | undefined;
    for await (const chunk of turn('slow', { abortSignal: abort.signal })) {
      if (chunk.type === 'session') {
        sessionId = chunk.sessionId;
        setTimeout(() => abort.abort(), 100);
      }
    }
    const resumed = resultOf(await collect(turn('hello', {}, sessionId)));
    expect(resumed).toMatchObject({ sessionId, text: 'Hello from fake vibe.' });
    expect(resumed.sessionNotFound).toBeUndefined();
  });

  test('a session whose turn failed to start is still saved under the reported id', async () => {
    const failed = resultOf(await collect(turn('auth-fail')));
    expect(failed.failure?.class).toBe('auth');
    const resumed = resultOf(await collect(turn('hello', {}, failed.sessionId)));
    expect(resumed.isError).toBeUndefined();
  });

  test('a frame the provider cannot read is protocol drift, reported as a result', async () => {
    const chunks = await collect(turn('drift'));
    expect(chunks.slice(-2).map(chunk => chunk.type)).toEqual(['result', 'settled']);
    expect(resultOf(chunks).failure).toMatchObject({
      class: 'misconfigured',
      evidence: expect.stringContaining('history/entryAdded'),
    });
  });

  test('a vibe process that dies mid-turn is a transient failure, not a crash', async () => {
    const chunks = await collect(turn('die'));
    expect(chunks.slice(-2).map(chunk => chunk.type)).toEqual(['result', 'settled']);
    expect(resultOf(chunks).failure?.class).toBe('transient');
  });

  test('a spend limit with an unknown model reports the unknown model, not missing prices', async () => {
    const result = resultOf(
      await collect(turn('hello', { maxBudgetUsd: 1, assistantConfig: { model: 'nope' } }))
    );
    expect(result.failure).toMatchObject({
      class: 'misconfigured',
      evidence: expect.stringContaining('Unknown model: nope'),
    });
  });

  test('turn messages steer the running turn, and none is sent after it ends', async () => {
    const abort = new AbortController();
    async function* messages() {
      yield 'also check the tests';
      await Bun.sleep(400);
      yield 'too late';
    }
    for await (const chunk of turn('slow', { abortSignal: abort.signal, turnMessages: messages() }))
      if (chunk.type === 'session') setTimeout(() => abort.abort(), 200);
    await Bun.sleep(400);
    expect(readFileSync(join(home, 'steered.log'), 'utf8')).toBe('also check the tests\n');
  });

  test('a workflow hook event vibe has no point for is reported, not dropped silently', async () => {
    const chunks = await collect(
      turn('hello', { nodeConfig: { hooks: { PreCompact: [{ response: {} }] } } })
    );
    expect(chunks[0]).toMatchObject({ type: 'warning', code: 'vibe.hook_event_unsupported' });
  });
});

describe('VibeProvider information hooks', () => {
  const signal = new AbortController().signal;
  const assistantConfig = { vibeAppServerPath: FAKE };

  test('checkCredential reads vibe sign-in without a session', async () => {
    expect(await provider.checkCredential({ assistantConfig, env: {}, signal })).toEqual({
      state: 'usable',
      source: 'native',
    });
    expect(
      await provider.checkCredential({
        assistantConfig,
        env: { FAKE_VIBE_SIGNED_OUT: '1' },
        signal,
      })
    ).toEqual({ state: 'not_connected', source: 'native' });
  });

  test('listModels lists vibe models with their thinking levels', async () => {
    const catalog = await provider.listModels({
      scope: 'install',
      assistantConfig,
      env: {},
      signal,
    });
    expect(catalog).toEqual({
      state: 'models',
      models: [
        { id: 'fake-model', label: 'Fake Model', reasoningLevels: ['low', 'high'] },
        { id: 'free-model', label: 'Free Model' },
      ],
    });
    expect(await provider.listModels({ scope: 'user', assistantConfig, env: {}, signal })).toEqual({
      state: 'not_connected',
    });
  });
});
