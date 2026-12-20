import { describe, expect, test } from 'bun:test';
import type { ProviderEvent } from '@archon/provider-contract';
import type { HookInvoke } from './app-server/wire';
import { type ClientHookDefinition, HookController, type NodeHooks } from './hooks';

function controller(hooks: NodeHooks, policy = {}, resumed = false) {
  const events: ProviderEvent[] = [];
  return {
    hooks: new HookController(policy, hooks, event => events.push(event), { resumed }),
    events,
  };
}

function call(hookType: HookInvoke['hookType'], input: Record<string, unknown> = {}): HookInvoke {
  return { hookId: `archon.${hookType}`, hookType, sessionId: 's', input };
}

const bash = { toolName: 'file_system.bash', toolCallId: 'c1', toolInput: { command: 'ls' } };

describe('HookController', () => {
  test('registers the governance hooks the node needs, failing closed before tools', () => {
    const usage: ClientHookDefinition = {
      id: 'archon.post_llm',
      type: 'post_llm',
      onError: 'allow',
    };
    // The usage-recording hook is always registered; governance hooks only as needed.
    expect(controller({}).hooks.definitions()).toEqual([usage]);
    expect(controller({}, { deniedTools: ['bash'] }).hooks.definitions()).toEqual([
      { id: 'archon.pre_tool', type: 'pre_tool', onError: 'block' },
      usage,
    ]);
    const all = controller({
      PreToolUse: [{ response: {}, timeout: 900 }],
      PostToolUse: [{ response: {} }],
      UserPromptSubmit: [{ response: {} }],
      Stop: [{ response: {} }],
    }).hooks.definitions();
    expect(all.map(def => [def.type, def.onError, def.match])).toEqual([
      ['pre_tool', 'block', undefined],
      ['post_tool', 'allow', undefined],
      ['pre_agent', 'block', 'main'],
      ['post_agent', 'allow', 'main'],
      ['post_llm', 'allow', undefined],
    ]);
    // Vibe caps a client hook's timeout at 300 seconds.
    expect(all[0]?.timeoutSeconds).toBe(300);
  });

  test('post_llm calls record per-model usage as tokens.calls evidence', () => {
    const { hooks } = controller({});
    expect(hooks.modelCallUsage()).toBeUndefined();
    expect(
      hooks.answer(
        call('post_llm', {
          usage: {
            input_tokens: 100,
            output_tokens: 10,
            cached_input_tokens: 40,
            cache_write_tokens: 0,
          },
        })
      )
    ).toEqual({});
    // No usage, and a call without both counts, record nothing.
    expect(hooks.answer(call('post_llm', { usage: null }))).toEqual({});
    expect(hooks.answer(call('post_llm', { usage: { input_tokens: 5 } }))).toEqual({});
    expect(hooks.modelCallUsage()).toEqual({
      calls: [{ input: 100, output: 10, cacheRead: 40, cacheWrite: 0 }],
      callsPartial: true,
    });
  });

  test('the tool policy answers before any workflow hook', () => {
    const { hooks } = controller(
      { PreToolUse: [{ response: { decision: 'approve' } }] },
      { deniedTools: ['bash'] }
    );
    expect(hooks.answer(call('pre_tool', bash))).toMatchObject({ decision: 'deny' });
  });

  test('a PreToolUse deny, ask or input rewrite becomes vibe pre_tool answers', () => {
    const deny = controller({
      PreToolUse: [
        {
          matcher: 'bash',
          response: {
            hookSpecificOutput: {
              permissionDecision: 'deny',
              permissionDecisionReason: 'no shell',
            },
          },
        },
      ],
    });
    expect(deny.hooks.answer(call('pre_tool', bash))).toEqual({
      decision: 'deny',
      reason: 'no shell',
    });
    expect(deny.events).toHaveLength(1);
    const ask = controller({
      PreToolUse: [{ response: { hookSpecificOutput: { permissionDecision: 'ask' } } }],
    });
    expect(ask.hooks.answer(call('pre_tool', bash))).toMatchObject({ decision: 'deny' });
    const rewrite = controller({
      PreToolUse: [{ response: { hookSpecificOutput: { updatedInput: { command: 'ls -la' } } } }],
    });
    expect(rewrite.hooks.answer(call('pre_tool', bash))).toEqual({
      toolInput: { command: 'ls -la' },
    });
    const other = controller({
      PreToolUse: [{ matcher: 'edit', response: { decision: 'block' } }],
    });
    expect(other.hooks.answer(call('pre_tool', bash))).toEqual({});
  });

  test('PostToolUse and UserPromptSubmit context is appended; SessionStart only on a new session', () => {
    const post = controller({
      PostToolUse: [{ response: { hookSpecificOutput: { additionalContext: 'check it' } } }],
    });
    expect(post.hooks.answer(call('post_tool', bash))).toEqual({ additionalContext: 'check it' });
    const fresh = controller({ SessionStart: [{ response: { additionalContext: 'welcome' } }] });
    expect(fresh.hooks.answer(call('pre_agent'))).toEqual({ additionalContext: 'welcome' });
    expect(fresh.hooks.answer(call('pre_agent'))).toEqual({});
    const resumed = controller(
      { SessionStart: [{ response: { additionalContext: 'welcome' } }] },
      {},
      true
    );
    expect(resumed.hooks.answer(call('pre_agent'))).toEqual({});
  });

  test('a Stop block asks the agent to continue once per turn, then lets it stop', () => {
    const { hooks } = controller({
      Stop: [{ response: { decision: 'block', reason: 'run the tests' } }],
    });
    expect(hooks.answer(call('post_agent'))).toEqual({ decision: 'deny', reason: 'run the tests' });
    expect(hooks.answer(call('post_agent'))).toEqual({});
  });

  test('events vibe has no hook point for are reported', () => {
    const { hooks } = controller({
      PreCompact: [{ response: {} }],
      PreToolUse: [{ response: {} }],
    });
    expect(hooks.unsupportedEvents()).toEqual(['PreCompact']);
  });
});
