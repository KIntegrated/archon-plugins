import { describe, expect, test } from 'bun:test';
import { evaluateToolCall, matchesToolRule } from './tool-policy';

describe('matchesToolRule', () => {
  test('a bare rule matches the tool name after its namespace', () => {
    expect(matchesToolRule('bash', 'file_system.bash', {})).toBe(true);
    expect(matchesToolRule('bash', 'file_system.bash_output', {})).toBe(false);
  });

  test('a rule with a namespace matches the full name, globs included', () => {
    expect(matchesToolRule('file_system.*', 'file_system.edit', {})).toBe(true);
    expect(matchesToolRule('github.*', 'file_system.edit', {})).toBe(false);
    expect(matchesToolRule('bash*', 'file_system.bash_output', {})).toBe(true);
  });

  test('a specifier narrows the rule to the primary argument', () => {
    const git = { command: 'git status' };
    expect(matchesToolRule('bash(git)', 'file_system.bash', git)).toBe(true);
    expect(matchesToolRule('bash(git *)', 'file_system.bash', git)).toBe(true);
    expect(matchesToolRule('bash(rm)', 'file_system.bash', git)).toBe(false);
    expect(matchesToolRule('read_file(src/)', 'file_system.read_file', { path: 'src/a.ts' })).toBe(
      true
    );
  });
});

describe('evaluateToolCall', () => {
  test('a denial wins over an allowance', () => {
    const decision = evaluateToolCall(
      { allowedTools: ['*'], deniedTools: ['bash'] },
      'file_system.bash',
      {}
    );
    expect(decision).toMatchObject({ allowed: false });
  });

  test('an allow list admits only what it names; no policy admits everything', () => {
    expect(evaluateToolCall({ allowedTools: ['read_file'] }, 'file_system.bash', {}).allowed).toBe(
      false
    );
    expect(evaluateToolCall({ allowedTools: [] }, 'file_system.read_file', {}).allowed).toBe(false);
    expect(evaluateToolCall({}, 'file_system.bash', {}).allowed).toBe(true);
  });
});
