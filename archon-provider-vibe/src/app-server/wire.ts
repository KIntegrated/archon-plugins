// The slice of vibe-app-server's JSON-RPC protocol this provider reads.
//
// Vibe owns the protocol (vibe/app_server/protocol.py, models.py and
// docs/reference/app-server-protocol.md in mistralai/mistral-vibe). These schemas parse only
// the fields the provider acts on and keep every other key, because vibe adds fields within
// protocol version 1. What the provider *sends* is the opposite: vibe rejects unknown fields
// (`ProtocolModel` forbids extras), so requests name only fields that version 1 declares.
import { z } from 'zod';

/** The app-server wire protocol version this provider speaks (`initialize.protocolVersion`). */
export const VIBE_APP_SERVER_PROTOCOL_VERSION = 1;

/** A JSON-RPC error from vibe. Vibe's own codes are strings (`not_found`); transport ones are numbers. */
export const rpcErrorSchema = z.looseObject({
  code: z.union([z.string(), z.number()]),
  message: z.string(),
  data: z.unknown().optional(),
});
export type RpcErrorPayload = z.infer<typeof rpcErrorSchema>;

export const initializeResultSchema = z.looseObject({
  serverInfo: z.looseObject({ name: z.string(), version: z.string() }),
  protocolVersion: z.number().int().optional(),
  registeredClientHooks: z.array(z.string()).optional(),
});

/** `PublicError`: why a turn or an effect failed, with a stable `code` (vibe `TurnErrorCode`). */
export const publicErrorSchema = z.looseObject({
  message: z.string(),
  code: z.string().nullish(),
  details: z.unknown().optional(),
});
export type PublicError = z.infer<typeof publicErrorSchema>;

export const publicTurnSchema = z.looseObject({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  status: z.enum(['in_progress', 'completed', 'failed', 'interrupted']),
  error: publicErrorSchema.nullish(),
  stopReason: z.enum(['limit', 'length']).nullish(),
  budgetStopReason: z.enum(['token_limit', 'price_limit']).nullish(),
  finalAnswer: z.string().nullish(),
  skipReason: z.string().nullish(),
  rejectReason: z.string().nullish(),
});
export type PublicTurn = z.infer<typeof publicTurnSchema>;

export const tokenUsageSchema = z.looseObject({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative().optional(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
});
export type VibeTokenUsage = z.infer<typeof tokenUsageSchema>;

/** The session summary in a snapshot; later `session/updated` patches change it in place. */
export const publicSessionSchema = z.looseObject({
  id: z.string().min(1),
  model: z.string().nullish(),
  tokenUsage: tokenUsageSchema.nullish(),
});

export const sessionStateSchema = z.looseObject({
  session: publicSessionSchema,
});

export const sessionOpenResultSchema = z.looseObject({
  state: sessionStateSchema,
});

export const turnStartResultSchema = z.looseObject({ turn: publicTurnSchema });

export const jsonPatchOpSchema = z.looseObject({
  op: z.string(),
  path: z.string(),
  value: z.unknown().optional(),
});
export type JsonPatchOp = z.infer<typeof jsonPatchOpSchema>;

/** A history entry. Its variant fields are read by the projector after patches apply. */
export const historyEntrySchema = z.looseObject({
  id: z.string().min(1),
  type: z.string(),
  turnId: z.string().nullish(),
});
export type HistoryEntry = z.infer<typeof historyEntrySchema>;

export const entryAddedSchema = z.looseObject({
  sessionId: z.string(),
  turnId: z.string().nullish(),
  entry: historyEntrySchema,
});

export const entryUpdatedSchema = z.looseObject({
  sessionId: z.string(),
  turnId: z.string().nullish(),
  entryId: z.string().min(1),
  patch: z.array(jsonPatchOpSchema),
});

export const sessionUpdatedSchema = z.looseObject({
  sessionId: z.string(),
  patch: z.array(jsonPatchOpSchema),
});

export const turnEventSchema = z.looseObject({
  sessionId: z.string(),
  turn: publicTurnSchema,
});

export const sessionStatsSchema = z.looseObject({
  sessionId: z.string(),
  stats: z.looseObject({
    inputPricePerMillion: z.number().nonnegative().optional(),
    outputPricePerMillion: z.number().nonnegative().optional(),
    cachedInputPricePerMillion: z.number().nonnegative().nullish(),
  }),
});

export const hookInvokeSchema = z.looseObject({
  hookId: z.string(),
  hookType: z.enum(['pre_tool', 'post_tool', 'pre_agent', 'post_agent', 'pre_llm', 'post_llm']),
  sessionId: z.string(),
  turnId: z.string().nullish(),
  parentSessionId: z.string().nullish(),
  /** The calling session's working directory; relative path rules resolve against it. */
  cwd: z.string().nullish(),
  input: z.record(z.string(), z.unknown()),
});
export type HookInvoke = z.infer<typeof hookInvokeSchema>;

export const preToolInputSchema = z.looseObject({
  toolName: z.string(),
  toolCallId: z.string().optional(),
  toolInput: z.unknown().optional(),
});

/** A `post_llm` hook input. Vibe dumps the call's usage mapping as-is (snake_case keys). */
export const postLlmInputSchema = z.looseObject({
  usage: z
    .looseObject({
      input_tokens: z.number().int().nonnegative().optional(),
      output_tokens: z.number().int().nonnegative().optional(),
      cached_input_tokens: z.number().int().nonnegative().optional(),
      cache_write_tokens: z.number().int().nonnegative().optional(),
    })
    .nullish(),
});

export const setupStatusSchema = z.looseObject({
  hasApiKey: z.boolean().optional(),
  activeCredentialSource: z.string().nullish(),
  activeModel: z.string().optional(),
});

export const configReadSchema = z.looseObject({
  config: z.looseObject({
    models: z.array(
      z.looseObject({
        alias: z.string().min(1),
        displayName: z.string().nullish(),
        thinkingLevels: z.array(z.string()).nullish(),
        missingApiKey: z.unknown().optional(),
        // Whether the model has prices, so a price budget can stop it. Older servers omit it.
        costBudgetAvailable: z.boolean().optional(),
      })
    ),
  }),
});
