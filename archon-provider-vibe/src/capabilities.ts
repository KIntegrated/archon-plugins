import type { EffortRung, ProviderCapabilities } from '@archon/provider-contract';
import { VIBE_KNOWN_TOOL_NAMES } from './tool-policy';

/**
 * The effort rungs vibe has thinking levels for (`--thinking`). A model accepts only the levels
 * its catalog entry lists (`thinkingLevels`); the provider clamps to those per turn.
 */
export const VIBE_EFFORTS = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const satisfies readonly EffortRung[];

/**
 * What this provider enforces, flag by flag:
 * - `hooks`, `toolRestrictions`: vibe client hooks (`hooks/invoke`) on a dedicated app server.
 *   `pre_tool` fails closed, and the provider refuses to start a session vibe did not
 *   register the hooks for.
 * - `mcp`, `skills`, `plugins`: false. Vibe loads the user's MCP servers, skills and plugins
 *   from its own config, and the app server has no switch that suppresses them per session,
 *   so a node naming one is refused before spend rather than run with ambient extras.
 * - `backgroundWork: 'unobserved'`: subagents and background shells exist in vibe, but this
 *   provider does not yet follow their lifecycles.
 * - `costControl`: the request's spend limit becomes vibe's `maxPrice`. Vibe refuses a turn
 *   on a model without prices (`pricing_unavailable`) rather than run it unbounded.
 * - `structuredOutput: 'best-effort'`: vibe has no output-schema option; the schema is put in
 *   the prompt and the reply parsed. A miss is corrected in the same session.
 * - `turnMessages`: `turn/steer` delivers a message into the running turn.
 */
export const VIBE_CAPABILITIES: ProviderCapabilities = {
  backgroundWork: 'unobserved',
  sessionResume: true,
  turnMessages: true,
  mcp: false,
  hooks: true,
  skills: false,
  plugins: false,
  agents: false,
  toolRestrictions: true,
  knownToolNames: VIBE_KNOWN_TOOL_NAMES,
  structuredOutput: 'best-effort',
  structuredOutputCorrection: 'same-session',
  requiresAllPropertiesRequired: false,
  envInjection: true,
  costControl: true,
  costReporting: true,
  tokenReporting: true,
  stopReasonReporting: true,
  turnCountReporting: false,
  resolvedModelReporting: true,
  effortControl: true,
  fallbackModel: false,
  sandbox: false,
  settingSources: false,
  nativeTools: false,
  containerExec: false,
};
