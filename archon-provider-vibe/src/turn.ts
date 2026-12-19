// Projects one vibe turn's notifications onto Archon provider events and its result.
//
// Vibe streams a turn as history entries: `history/entryAdded` creates one, and
// `history/entryUpdated` patches it until its `generationStatus` is `completed`. Text and
// reasoning entries are sent once, when they complete and are committed (a draft a hook sent
// back for a retry is never committed), which is the block boundary the contract asks
// providers to coalesce at. An effect entry is a tool call: its first sight opens it, its
// terminal state closes it. Token usage is the session's running total, so the turn's usage
// is the difference from the total when the session opened.
import {
  type ProviderEvent,
  type ProviderFailure,
  type ProviderResult,
  type TokenUsage,
  truncateToolOutput,
} from '@archon/provider-contract';
import { applyPatch } from './app-server/json-patch';
import { VibeProtocolError } from './app-server/rpc';
import {
  entryAddedSchema,
  entryUpdatedSchema,
  type PublicTurn,
  sessionStatsSchema,
  sessionUpdatedSchema,
  turnEventSchema,
  type VibeTokenUsage,
  tokenUsageSchema,
} from './app-server/wire';
import { classifyTurnError } from './failure';

type Entry = Record<string, unknown>;

const TERMINAL_EFFECT_STATES = new Set(['completed', 'failed', 'cancelled', 'skipped']);
/** Hook ids this provider registers; their notices are reported by `HookController` instead. */
const ARCHON_HOOK_PREFIX = 'archon.';

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function committed(entry: Entry): boolean {
  return entry.generationStatus === 'completed' && record(entry.outcome)?.type === 'committed';
}

function messageText(entry: Entry): string {
  const content = Array.isArray(entry.content) ? entry.content : [];
  return content
    .map(block => {
      const item = record(block);
      return item?.type === 'text' && typeof item.text === 'string' ? item.text : '';
    })
    .join('');
}

export class TurnProjector {
  private turnId: string | undefined;
  private readonly entries = new Map<string, Entry>();
  private readonly sent = new Set<string>();
  private readonly openTools = new Set<string>();
  private readonly closedTools = new Set<string>();
  private readonly session: Entry;
  private readonly baseline: VibeTokenUsage | undefined;
  private prices: { input: number; output: number; cached: number | undefined } | undefined;
  private lastAnswer: string | undefined;
  private warnedApproval = false;
  completed: PublicTurn | undefined;

  constructor(
    private readonly sessionId: string,
    session: Entry
  ) {
    this.session = structuredClone(session);
    this.baseline = this.usage();
  }

  /** The turn `turn/start` admitted. Notifications for it may already have arrived. */
  adoptTurn(turnId: string): void {
    this.claim(turnId);
  }

  private claim(turnId: string | null | undefined): boolean {
    if (!turnId) return false;
    if (this.turnId === undefined) this.turnId = turnId;
    return this.turnId === turnId;
  }

  handle(method: string, params: unknown): ProviderEvent[] {
    switch (method) {
      case 'history/entryAdded': {
        const event = entryAddedSchema.parse(params);
        if (event.sessionId !== this.sessionId) return [];
        if (!this.claim(event.entry.turnId ?? event.turnId)) return [];
        const entry = structuredClone(event.entry) as Entry;
        this.entries.set(event.entry.id, entry);
        return this.project(entry, true);
      }
      case 'history/entryUpdated': {
        const event = entryUpdatedSchema.parse(params);
        if (event.sessionId !== this.sessionId) return [];
        const entry = this.entries.get(event.entryId);
        if (!entry) {
          if (this.claim(event.turnId) && event.turnId) {
            throw new VibeProtocolError('vibe patched a history entry it never added');
          }
          return [];
        }
        applyPatch(entry, event.patch);
        return this.project(entry, false);
      }
      case 'session/updated': {
        const event = sessionUpdatedSchema.parse(params);
        if (event.sessionId === this.sessionId) applyPatch(this.session, event.patch);
        return [];
      }
      case 'session/statsUpdated': {
        const event = sessionStatsSchema.parse(params);
        if (event.sessionId !== this.sessionId) return [];
        const { inputPricePerMillion, outputPricePerMillion, cachedInputPricePerMillion } =
          event.stats;
        if (inputPricePerMillion !== undefined && outputPricePerMillion !== undefined) {
          this.prices = {
            input: inputPricePerMillion,
            output: outputPricePerMillion,
            cached: cachedInputPricePerMillion ?? undefined,
          };
        }
        return [];
      }
      case 'turn/started': {
        const event = turnEventSchema.parse(params);
        if (event.sessionId === this.sessionId) this.claim(event.turn.id);
        return [];
      }
      case 'turn/retrying': {
        // Vibe waits for a model retry: progress, not a new phase of work.
        return record(params)?.sessionId === this.sessionId ? [{ type: 'heartbeat' }] : [];
      }
      case 'turn/completed': {
        const event = turnEventSchema.parse(params);
        if (event.sessionId === this.sessionId && this.claim(event.turn.id))
          this.completed = event.turn;
        return [];
      }
      default:
        return [];
    }
  }

  private project(entry: Entry, added: boolean): ProviderEvent[] {
    const id = String(entry.id);
    switch (entry.type) {
      case 'message': {
        if (entry.role !== 'assistant' || this.sent.has(id) || !committed(entry)) return [];
        this.sent.add(id);
        const text = messageText(entry);
        if (!text) return [];
        this.lastAnswer = text;
        return [{ type: 'agent_message_chunk', text }];
      }
      case 'reasoning': {
        if (this.sent.has(id) || !committed(entry)) return [];
        this.sent.add(id);
        const text = str(entry.text);
        return text ? [{ type: 'agent_thought_chunk', text }] : [];
      }
      case 'effect':
        return this.projectEffect(id, entry);
      case 'checkpoint': {
        if (entry.kind !== 'compaction') return [];
        if (added && entry.generationStatus !== 'completed')
          return [{ type: 'compaction', phase: 'started' }];
        if (entry.generationStatus === 'completed' && !this.sent.has(id)) {
          this.sent.add(id);
          return [{ type: 'compaction', phase: 'completed' }];
        }
        return [];
      }
      case 'notice':
        return added ? this.projectNotice(id, entry) : [];
      case 'callback':
        return added ? this.projectCallback(entry) : [];
      default:
        return [];
    }
  }

  private projectEffect(id: string, entry: Entry): ProviderEvent[] {
    if (this.closedTools.has(id)) return [];
    const events: ProviderEvent[] = [];
    const detail = record(entry.detail);
    if (!this.openTools.has(id)) {
      this.openTools.add(id);
      const summary = str(record(detail?.display)?.summary);
      events.push({
        type: 'tool_call',
        toolCallId: id,
        name: str(detail?.toolName) ?? str(entry.title) ?? 'tool',
        ...(summary ? { title: summary } : {}),
        ...(detail?.input !== undefined ? { rawInput: detail.input as never } : {}),
      });
    }
    const state = record(entry.state);
    const status = str(state?.status);
    if (!state || !status || !TERMINAL_EFFECT_STATES.has(status)) return events;
    this.openTools.delete(id);
    this.closedTools.add(id);
    events.push(toolUpdate(id, status, state));
    return events;
  }

  private projectNotice(id: string, entry: Entry): ProviderEvent[] {
    const detail = record(entry.detail);
    if (detail?.kind === 'hook_completed') {
      const hookName = str(detail.hookName) ?? 'vibe';
      if (hookName.startsWith(ARCHON_HOOK_PREFIX)) return [];
      return [
        {
          type: 'hook',
          hookId: id,
          hookName,
          hookEvent: str(detail.scope) ?? 'unknown',
          status: detail.status === 'error' ? 'failed' : 'succeeded',
        },
      ];
    }
    if (entry.level !== 'warning' && entry.level !== 'error') return [];
    return [
      {
        type: 'warning',
        code: `vibe.notice.${str(detail?.kind) ?? 'unknown'}`,
        message: str(entry.message) ?? 'vibe reported a notice',
      },
    ];
  }

  private projectCallback(entry: Entry): ProviderEvent[] {
    // Archon advertises no callback kinds, so vibe refuses every approval or question itself.
    // Say so once, because the refusal otherwise reads as the agent's own choice.
    if (this.warnedApproval) return [];
    this.warnedApproval = true;
    return [
      {
        type: 'warning',
        code: 'vibe.callback_unanswered',
        message: `vibe asked "${str(entry.title) ?? 'for input'}", which an Archon run cannot answer, so vibe refused it. Set assistants.vibe.approvalPolicy, and govern tools with allowed_tools / denied_tools.`,
      },
    ];
  }

  /** Closes the calls vibe left open when the turn ended: they did not finish. */
  closeOpenTools(): ProviderEvent[] {
    const events: ProviderEvent[] = [...this.openTools].map(id => ({
      type: 'tool_call_update',
      toolCallId: id,
      status: 'cancelled',
    }));
    for (const id of this.openTools) this.closedTools.add(id);
    this.openTools.clear();
    return events;
  }

  private usage(): VibeTokenUsage | undefined {
    const parsed = tokenUsageSchema.safeParse(this.session.tokenUsage);
    return parsed.success ? parsed.data : undefined;
  }

  tokens(): TokenUsage | undefined {
    const now = this.usage();
    if (!now) return undefined;
    const input = now.inputTokens - (this.baseline?.inputTokens ?? 0);
    const output = now.outputTokens - (this.baseline?.outputTokens ?? 0);
    const cacheRead = (now.cachedInputTokens ?? 0) - (this.baseline?.cachedInputTokens ?? 0);
    if (input < 0 || output < 0) return undefined;
    return { input, output, total: input + output, ...(cacheRead > 0 ? { cacheRead } : {}) };
  }

  /** Cost from vibe's own per-model prices. Vibe reads an unpriced model as free; that is unknown here. */
  cost(tokens: TokenUsage | undefined): number | undefined {
    const prices = this.prices;
    if (!tokens || !prices || (prices.input === 0 && prices.output === 0)) return undefined;
    const cached = tokens.cacheRead ?? 0;
    const uncached = Math.max(0, tokens.input - cached);
    return (
      (uncached * prices.input +
        cached * (prices.cached ?? prices.input) +
        tokens.output * prices.output) /
      1e6
    );
  }

  result(turn: PublicTurn): ProviderResult {
    const tokens = this.tokens();
    const cost = this.cost(tokens);
    const model = str(this.session.model);
    const base: ProviderResult = {
      sessionId: this.sessionId,
      ...(tokens ? { tokens } : {}),
      ...(cost !== undefined ? { cost } : {}),
      ...(model ? { resolvedModel: { id: model } } : {}),
    };
    const text = turn.finalAnswer ?? this.lastAnswer;
    if (turn.status === 'completed') {
      return {
        ...base,
        ...(text ? { text } : {}),
        stopReason:
          turn.stopReason === 'length'
            ? 'max_tokens'
            : turn.stopReason === 'limit'
              ? 'max_turn_requests'
              : 'end_turn',
      };
    }
    const failure: ProviderFailure =
      turn.status === 'failed' && turn.error
        ? classifyTurnError(turn.error)
        : turn.budgetStopReason === 'price_limit'
          ? {
              class: 'budget_exceeded',
              evidence: 'vibe stopped the turn at its price limit (price_limit)',
            }
          : turn.budgetStopReason === 'token_limit'
            ? {
                class: 'budget_exceeded',
                evidence: 'vibe stopped the turn at its token limit (token_limit)',
              }
            : {
                class: 'unknown',
                evidence:
                  turn.status === 'interrupted'
                    ? 'vibe interrupted the turn without a reason'
                    : 'vibe failed the turn without an error',
              };
    return {
      ...base,
      ...(text ? { text } : {}),
      isError: true,
      failure,
      errors: [failure.evidence],
    };
  }
}

function toolUpdate(id: string, status: string, state: Record<string, unknown>): ProviderEvent {
  if (status === 'completed') {
    const output =
      str(state.outputText) ?? (state.output == null ? undefined : JSON.stringify(state.output));
    return {
      type: 'tool_call_update',
      toolCallId: id,
      status: 'completed',
      ...(output ? truncateToolOutput(output) : {}),
    };
  }
  if (status === 'failed') {
    const message = str(record(state.error)?.message) ?? str(state.outputText);
    return {
      type: 'tool_call_update',
      toolCallId: id,
      status: 'failed',
      ...(message ? truncateToolOutput(message) : {}),
    };
  }
  if (status === 'skipped') {
    // A skipped call is one vibe declined to run: a hook denial or an approval refusal.
    const reason = str(state.reason);
    return {
      type: 'tool_call_update',
      toolCallId: id,
      status: 'failed',
      refused: true,
      ...(reason ? truncateToolOutput(reason) : {}),
    };
  }
  const reason = str(state.reason);
  return {
    type: 'tool_call_update',
    toolCallId: id,
    status: 'cancelled',
    ...(reason ? truncateToolOutput(reason) : {}),
  };
}
