// `assistants.vibe` settings. Each one maps to a vibe-app-server session option; anything not
// set here is left to the user's own vibe configuration (`~/.vibe/config.toml`).
import {
  InvalidProviderRunConfigError,
  normalizedConfigString,
  type ProviderConfigScope,
  snapshotConfigSchema,
  withConfigError,
} from '@archon/provider-contract';
import { z } from 'zod';

/** Vibe's approval policies (`--approval-policy`). Unset uses the user's `default_approval_policy`. */
export const VIBE_APPROVAL_POLICIES = [
  'ask',
  'accept-edits',
  'smart-approve',
  'auto-approve',
] as const;

const nonBlank = normalizedConfigString(
  z.string().regex(/\S/, 'expected a non-blank string'),
  'trim'
);

const portableFields = {
  /** A vibe model alias (`vibe --model`), as `config.toml`'s `[[models]]` or the catalog name it. */
  model: nonBlank.optional(),
  approvalPolicy: withConfigError(`expected one of ${VIBE_APPROVAL_POLICIES.join(', ')}`, error =>
    z.enum(VIBE_APPROVAL_POLICIES, { error })
  ).optional(),
  /** A vibe agent: `default`, or a custom one from `~/.vibe/agents/<name>.toml` (`vibe --agent`). */
  agent: nonBlank.optional(),
  /**
   * Trust the working directory for the session, so vibe reads its `AGENTS.md` and project
   * `.vibe/` config. Default true: Archon runs in worktrees vibe has never seen, and without
   * trust it would drop the project's guidance. A folder the user marked untrusted in vibe
   * stays untrusted; the grant is never saved.
   */
  trustWorkspace: z.boolean().optional(),
};

const localFields = {
  /** Path to the `vibe-app-server` executable. Default: found on PATH. */
  vibeAppServerPath: nonBlank.optional(),
};

const fields = { ...portableFields, ...localFields };

export const configSchemas = {
  install: z.strictObject(fields),
  run: z.strictObject(fields),
  snapshot: snapshotConfigSchema(portableFields, localFields),
} satisfies Record<ProviderConfigScope, z.ZodType>;

export type VibeConfig = z.output<typeof configSchemas.install>;

/** Parses settings strictly: an unknown or invalid key is the operator's to fix, never dropped. */
export function parseVibeConfig(raw: unknown, scope: ProviderConfigScope = 'run'): VibeConfig {
  const parsed = configSchemas[scope].safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  if (!issue) throw new InvalidProviderRunConfigError('', 'invalid provider settings');
  const path = [
    ...issue.path,
    ...(issue.code === 'unrecognized_keys' ? [issue.keys[0] ?? ''] : []),
  ].join('.');
  throw new InvalidProviderRunConfigError(
    path,
    issue.code === 'unrecognized_keys' ? 'unknown provider setting' : issue.message
  );
}
