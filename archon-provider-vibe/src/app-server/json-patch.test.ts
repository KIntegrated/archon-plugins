import { describe, expect, test } from 'bun:test';
import { applyPatch } from './json-patch';
import { VibeProtocolError } from './rpc';

describe('applyPatch', () => {
  test('applies the ops vibe sends, append included', () => {
    const entry: Record<string, unknown> = {
      text: 'The',
      content: [{ type: 'text', text: 'Hel' }],
      state: { status: 'running' },
      status: { activeTurnId: 't' },
    };
    applyPatch(entry, [
      { op: 'append', path: '/text', value: ' user' },
      { op: 'append', path: '/content/0/text', value: 'lo' },
      { op: 'replace', path: '/state', value: { status: 'completed' } },
      { op: 'add', path: '/state/durationMs', value: 3 },
      { op: 'remove', path: '/status/activeTurnId' },
      { op: 'append', path: '/state/outputText', value: 'ok' },
    ]);
    expect(entry).toEqual({
      text: 'The user',
      content: [{ type: 'text', text: 'Hello' }],
      state: { status: 'completed', durationMs: 3, outputText: 'ok' },
      status: {},
    });
  });

  test('an op or path it cannot apply is a protocol error, not a silent skip', () => {
    expect(() => applyPatch({}, [{ op: 'move', path: '/a' }])).toThrow(VibeProtocolError);
    expect(() => applyPatch({}, [{ op: 'replace', path: '/missing/child', value: 1 }])).toThrow(
      VibeProtocolError
    );
    expect(() => applyPatch({ n: 1 }, [{ op: 'append', path: '/n', value: 'x' }])).toThrow(
      VibeProtocolError
    );
  });
});
