// Archon's per-node governance as vibe client hooks (`capabilities.clientHookDefinitions`).
//
// Vibe calls `hooks/invoke` on the connection that registered a hook, before or after the
// point it names, for the root session and its subagents. This module decides each call:
// first the node's tool policy, then the node's workflow `hooks:` (Claude's static JSON hook
// responses). Vibe's own hooks.toml and plugin hooks still run first, so the user's native
// configuration is kept; Archon's hooks only add to it.
//
// Workflow events map to vibe hook points where vibe has the concept:
//   PreToolUse → pre_tool      PostToolUse → post_tool
//   UserPromptSubmit, SessionStart → pre_agent (main session only)
//   Stop → post_agent (main session only)
// Any other event has no vibe equivalent; the turn reports it with a warning and skips it.
//
// One further hook is always registered, `archon.post_llm`: it only records the per-call
// usage vibe reports after each model response, for the turn result's `tokens.calls`.
import type { ModelCallUsage, ProviderEvent } from '@archon/provider-contract';
import { type HookInvoke, postLlmInputSchema, preToolInputSchema } from './app-server/wire';
import { bareToolName, evaluateToolCall, hasToolPolicy, type ToolPolicy } from './tool-policy';

export interface HookMatcher {
  matcher?: string;
  response: Record<string, unknown>;
  timeout?: number;
}
export type NodeHooks = Partial<Record<string, readonly HookMatcher[]>>;

/** A client hook definition, as `initialize.capabilities.clientHookDefinitions` takes it. */
export interface ClientHookDefinition {
  id: string;
  type: 'pre_tool' | 'post_tool' | 'pre_agent' | 'post_agent' | 'post_llm';
  match?: string;
  timeoutSeconds?: number;
  onError: 'allow' | 'block';
}

/** The usage-recording hook's id. It is optional: a vibe that predates `post_llm` client
 * hooks rejects the whole definition list at `initialize`, and the connection falls back to
 * registering the governance hooks alone (see `connect`). */
export const MODEL_CALL_USAGE_HOOK_ID = 'archon.post_llm';

export type HookAnswer = Record<string, unknown>;

const SUPPORTED_EVENTS = new Set([
  'PreToolUse',
  'PostToolUse',
  'UserPromptSubmit',
  'SessionStart',
  'Stop',
]);
/** Vibe's alias for the root session's agent in a hook `match`. */
const MAIN_AGENT = 'main';
/** Vibe caps a client hook's timeout at 300 seconds. */
const MAX_TIMEOUT_SECONDS = 300;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Claude's hook matcher is an anchored regex over the tool name; vibe names have two spellings. */
function matcherHits(matcher: string | undefined, toolName: string): boolean {
  if (matcher === undefined || matcher === '' || matcher === '*') return true;
  let pattern: RegExp;
  try {
    pattern = new RegExp(`^(?:${matcher})$`);
  } catch {
    return matcher === toolName || matcher === bareToolName(toolName);
  }
  return pattern.test(toolName) || pattern.test(bareToolName(toolName));
}

function blocks(response: Record<string, unknown>): boolean {
  const specific = asRecord(response.hookSpecificOutput);
  const decision = specific?.permissionDecision ?? response.decision;
  return decision === 'deny' || decision === 'block' || response.continue === false;
}

function reasonOf(response: Record<string, unknown>): string | undefined {
  const specific = asRecord(response.hookSpecificOutput);
  return (
    text(specific?.permissionDecisionReason) ??
    text(response.reason) ??
    text(response.stopReason) ??
    text(response.systemMessage)
  );
}

function contextOf(response: Record<string, unknown>): string | undefined {
  const specific = asRecord(response.hookSpecificOutput);
  return text(specific?.additionalContext) ?? text(response.additionalContext);
}

function timeoutOf(matchers: readonly HookMatcher[] | undefined): number | undefined {
  const longest = Math.max(0, ...(matchers ?? []).map(entry => entry.timeout ?? 0));
  return longest > 0 ? Math.min(longest, MAX_TIMEOUT_SECONDS) : undefined;
}

export class HookController {
  private stopBlocked = false;
  private runs = 0;
  private sessionStartApplied: boolean;
  private readonly modelCalls: ModelCallUsage[] = [];

  constructor(
    private readonly policy: ToolPolicy,
    private readonly hooks: NodeHooks,
    private readonly emit: (event: ProviderEvent) => void,
    options: { resumed: boolean }
  ) {
    // SessionStart context belongs to a session's first turn only.
    this.sessionStartApplied = options.resumed;
  }

  /** Workflow hook events with no vibe hook point, for the turn to report once. */
  unsupportedEvents(): string[] {
    return Object.keys(this.hooks).filter(
      event => !SUPPORTED_EVENTS.has(event) && (this.hooks[event]?.length ?? 0) > 0
    );
  }

  definitions(): ClientHookDefinition[] {
    const defs: ClientHookDefinition[] = [];
    const add = (def: ClientHookDefinition, matchers: readonly HookMatcher[] | undefined) => {
      const timeoutSeconds = timeoutOf(matchers);
      defs.push(timeoutSeconds === undefined ? def : { ...def, timeoutSeconds });
    };
    if (hasToolPolicy(this.policy) || this.hooks.PreToolUse?.length) {
      // Fail closed: a policy that cannot be consulted must not let the call run.
      add({ id: 'archon.pre_tool', type: 'pre_tool', onError: 'block' }, this.hooks.PreToolUse);
    }
    if (this.hooks.PostToolUse?.length) {
      add({ id: 'archon.post_tool', type: 'post_tool', onError: 'allow' }, this.hooks.PostToolUse);
    }
    const promptMatchers = [
      ...(this.hooks.UserPromptSubmit ?? []),
      ...(this.hooks.SessionStart ?? []),
    ];
    if (promptMatchers.length > 0) {
      add(
        { id: 'archon.pre_agent', type: 'pre_agent', match: MAIN_AGENT, onError: 'block' },
        promptMatchers
      );
    }
    if (this.hooks.Stop?.length) {
      // post_agent is not a strict point in vibe, so it only accepts `allow` as its error policy.
      add(
        { id: 'archon.post_agent', type: 'post_agent', match: MAIN_AGENT, onError: 'allow' },
        this.hooks.Stop
      );
    }
    // Always registered, for every turn: per-model-call usage evidence for `tokens.calls`.
    // `allow` keeps a hook failure from touching the model's response.
    defs.push({ id: MODEL_CALL_USAGE_HOOK_ID, type: 'post_llm', onError: 'allow' });
    return defs;
  }

  /** Per-model-call usage evidence collected during the turn, or undefined when vibe
   * reported none. `callsPartial` is always true: whether the hooked calls cover the
   * session's token totals cannot be verified (utility and subagent calls may not all
   * reach this connection), so the breakdown never claims complete coverage. */
  modelCallUsage(): { calls: ModelCallUsage[]; callsPartial: true } | undefined {
    return this.modelCalls.length > 0 ? { calls: this.modelCalls, callsPartial: true } : undefined;
  }

  answer(call: HookInvoke): HookAnswer {
    switch (call.hookType) {
      case 'pre_tool':
        return this.preTool(call);
      case 'post_tool':
        return this.postTool(call);
      case 'pre_agent':
        return this.preAgent();
      case 'post_agent':
        return this.postAgent();
      case 'post_llm':
        return this.postLlm(call);
      default:
        return {};
    }
  }

  private postLlm(call: HookInvoke): HookAnswer {
    const parsed = postLlmInputSchema.safeParse(call.input);
    const usage = parsed.success ? parsed.data.usage : undefined;
    if (usage) {
      const input = usage.input_tokens;
      const output = usage.output_tokens;
      // A call without both counts cannot enter `tokens.calls`: the contract requires them.
      if (typeof input === 'number' && typeof output === 'number') {
        this.modelCalls.push({
          input,
          output,
          ...(typeof usage.cached_input_tokens === 'number'
            ? { cacheRead: usage.cached_input_tokens }
            : {}),
          ...(typeof usage.cache_write_tokens === 'number'
            ? { cacheWrite: usage.cache_write_tokens }
            : {}),
        });
      }
    }
    return {};
  }

  /** Reports that a workflow hook answered this call, so the run's event log shows it acted. */
  private reported(event: string): void {
    this.runs += 1;
    this.emit({
      type: 'hook',
      hookId: `archon-node-hooks-${String(this.runs)}`,
      hookName: 'archon-node-hooks',
      hookEvent: event,
      status: 'succeeded',
    });
  }

  private preTool(call: HookInvoke): HookAnswer {
    const input = preToolInputSchema.parse(call.input);
    const access = evaluateToolCall(
      this.policy,
      input.toolName,
      input.toolInput,
      call.cwd ?? undefined
    );
    if (!access.allowed) return { decision: 'deny', reason: access.reason };
    const matched = (this.hooks.PreToolUse ?? []).filter(entry =>
      matcherHits(entry.matcher, input.toolName)
    );
    if (matched.length === 0) return {};
    this.reported('PreToolUse');
    for (const entry of matched) {
      const specific = asRecord(entry.response.hookSpecificOutput);
      const decision = specific?.permissionDecision ?? entry.response.decision;
      if (blocks(entry.response)) {
        return {
          decision: 'deny',
          reason: reasonOf(entry.response) ?? 'Blocked by an Archon PreToolUse hook.',
        };
      }
      // No one answers a prompt in an Archon run, so an `ask` cannot be granted: deny it, saying why.
      if (decision === 'ask') {
        return {
          decision: 'deny',
          reason:
            reasonOf(entry.response) ??
            'An Archon PreToolUse hook asked for approval, which this run cannot give.',
        };
      }
      const updated = asRecord(specific?.updatedInput);
      if (updated) return { toolInput: updated };
    }
    return {};
  }

  private postTool(call: HookInvoke): HookAnswer {
    const input = preToolInputSchema.parse(call.input);
    const matched = (this.hooks.PostToolUse ?? []).filter(entry =>
      matcherHits(entry.matcher, input.toolName)
    );
    if (matched.length === 0) return {};
    this.reported('PostToolUse');
    for (const entry of matched) {
      if (blocks(entry.response)) {
        return {
          decision: 'deny',
          reason: reasonOf(entry.response) ?? 'Blocked by an Archon PostToolUse hook.',
        };
      }
    }
    const context = matched
      .map(entry => contextOf(entry.response))
      .filter(Boolean)
      .join('\n\n');
    return context ? { additionalContext: context } : {};
  }

  private preAgent(): HookAnswer {
    const matchers = [...(this.hooks.UserPromptSubmit ?? [])];
    if (!this.sessionStartApplied) {
      matchers.unshift(...(this.hooks.SessionStart ?? []));
      this.sessionStartApplied = true;
    }
    if (matchers.length === 0) return {};
    this.reported('UserPromptSubmit');
    for (const entry of matchers) {
      if (blocks(entry.response)) {
        return {
          decision: 'deny',
          reason: reasonOf(entry.response) ?? 'Blocked by an Archon UserPromptSubmit hook.',
        };
      }
    }
    const context = matchers
      .map(entry => contextOf(entry.response))
      .filter(Boolean)
      .join('\n\n');
    return context ? { additionalContext: context } : {};
  }

  private postAgent(): HookAnswer {
    // A static Stop response would block every answer forever: like Claude's
    // `stop_hook_active`, a turn honours one block and then lets the agent stop.
    if (this.stopBlocked) return {};
    const matchers = this.hooks.Stop ?? [];
    this.reported('Stop');
    for (const entry of matchers) {
      if (blocks(entry.response)) {
        this.stopBlocked = true;
        return {
          decision: 'deny',
          reason: reasonOf(entry.response) ?? 'An Archon Stop hook asked the agent to continue.',
        };
      }
    }
    return {};
  }
}
