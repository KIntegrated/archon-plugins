// Evaluates a node's `allowed_tools` / `denied_tools` against one vibe tool call.
//
// Vibe reports a call by its namespaced name (`file_system.bash`, `<mcp server>.<tool>`) and
// configures built-in tools by the bare name after the namespace (`bash`, the keys of
// `[tools.*]` in config.toml). A rule may use either: a rule containing `.` matches the full
// name, any other rule matches the bare name. `*` is a glob, and `tool(spec)` narrows a rule to
// calls whose primary argument (the command, path or URL) matches `spec`, as Claude's rules do.
import { isAbsolute, relative } from 'node:path';

/** Vibe's built-in tool names, from `vibe config schema` (`tools.properties`) on vibe 3.2.7. */
export const VIBE_KNOWN_TOOL_NAMES = [
  'ask_user_question',
  'bash',
  'bash_log_file',
  'bash_output',
  'bash_sessions',
  'bash_stdin',
  'edit',
  'git_bash',
  'git_bash_log_file',
  'git_bash_output',
  'git_bash_sessions',
  'git_bash_stdin',
  'grep',
  'powershell',
  'powershell_log_file',
  'powershell_output',
  'powershell_sessions',
  'powershell_stdin',
  'read_file',
  'skill',
  'task',
  'todo',
  'web_fetch',
  'web_search',
  'write_file',
] as const;

export interface ToolPolicy {
  allowedTools?: readonly string[];
  deniedTools?: readonly string[];
}

export type ToolDecision = { allowed: true } | { allowed: false; reason: string };

const SPECIFIER = /^([^(]+)\((.*)\)$/;
/** Argument keys that hold a call's primary target, in the order vibe's tools use them. */
const PRIMARY_ARGUMENT_KEYS = ['command', 'file_path', 'path', 'url', 'query', 'pattern'] as const;
/** Keys whose value is a filesystem path. Vibe passes these to hooks as absolute paths. */
const PATH_KEYS = new Set<string>(['file_path', 'path']);

export function hasToolPolicy(policy: ToolPolicy): boolean {
  return policy.allowedTools !== undefined || (policy.deniedTools?.length ?? 0) > 0;
}

export function bareToolName(toolName: string): string {
  const dot = toolName.lastIndexOf('.');
  return dot === -1 ? toolName : toolName.slice(dot + 1);
}

function globMatches(pattern: string, value: string): boolean {
  if (!pattern.includes('*')) return pattern === value;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*');
  return new RegExp(`^${escaped}$`).test(value);
}

function nameMatches(ruleName: string, toolName: string): boolean {
  return globMatches(ruleName, ruleName.includes('.') ? toolName : bareToolName(toolName));
}

/**
 * The values a specifier may match: the call's primary argument and, for a path inside the
 * session's working directory, the same path relative to it, so `read_file(src/)` covers
 * the absolute `<cwd>/src/a.ts` vibe reports.
 */
function primaryTargets(input: unknown, cwd: string | undefined): string[] {
  if (typeof input !== 'object' || input === null) return [''];
  const record = input as Record<string, unknown>;
  for (const key of PRIMARY_ARGUMENT_KEYS) {
    const value = record[key];
    if (typeof value !== 'string' || value.length === 0) continue;
    if (!PATH_KEYS.has(key) || cwd === undefined || !isAbsolute(value)) return [value];
    const inside = relative(cwd, value);
    return inside && !inside.startsWith('..') && !isAbsolute(inside) ? [value, inside] : [value];
  }
  return [''];
}

function specifierMatches(specifier: string, target: string): boolean {
  if (specifier.includes('*')) return globMatches(specifier, target);
  // A specifier ending in `/` names a directory: it covers every path under it.
  if (specifier.endsWith('/')) return target.startsWith(specifier);
  return (
    target === specifier || target.startsWith(`${specifier} `) || target.startsWith(`${specifier}/`)
  );
}

export function matchesToolRule(
  rule: string,
  toolName: string,
  input: unknown,
  cwd?: string
): boolean {
  const trimmed = rule.trim();
  if (trimmed === '') return false;
  if (trimmed === '*') return true;
  const spec = SPECIFIER.exec(trimmed);
  if (!spec) return nameMatches(trimmed, toolName);
  const [, ruleName = '', specifier = ''] = spec;
  if (!nameMatches(ruleName.trim(), toolName)) return false;
  return primaryTargets(input, cwd).some(target => specifierMatches(specifier, target));
}

/** Denials win over allowances; an `allowedTools` list admits only what it names. */
export function evaluateToolCall(
  policy: ToolPolicy,
  toolName: string,
  input: unknown,
  cwd?: string
): ToolDecision {
  if (policy.deniedTools?.some(rule => matchesToolRule(rule, toolName, input, cwd))) {
    return {
      allowed: false,
      reason: `Tool '${toolName}' is denied by the Archon workflow's denied_tools.`,
    };
  }
  if (
    policy.allowedTools !== undefined &&
    !policy.allowedTools.some(rule => matchesToolRule(rule, toolName, input, cwd))
  ) {
    return {
      allowed: false,
      reason: `Tool '${toolName}' is not in the Archon workflow's allowed_tools.`,
    };
  }
  return { allowed: true };
}
