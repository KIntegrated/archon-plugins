import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { InvalidProviderRunConfigError } from '@archon/provider-contract';
import pkg from '../package.json';
import { parseAgyConfig } from './config';
import { descriptor } from './descriptor';

describe('agy config schemas', () => {
  const valid = {
    model: '  gemini-3.8-flash-medium  ',
    effort: 'high',
    mode: 'accept-edits',
    sandbox: true,
    skipPermissions: true,
    agyBinaryPath: '/usr/local/bin/agy',
    agent: 'reviewer',
    additionalDirectories: ['/extra/dir'],
    includeDefaultCustomizations: false,
  };

  const invalidCases: Record<string, unknown>[] = [
    { model: '   ' },
    { model: 123 },
    { effort: 'ultra' },
    { mode: 'turbo' },
    { sandbox: 'yes' },
    { skipPermissions: 'yes' },
    { agyBinaryPath: '' },
    { additionalDirectories: [42] },
    { unknownKey: true },
  ];

  test('descriptor JSON schemas match parseAgyConfig across all scopes', () => {
    const { config } = descriptor;
    if (!config) throw new Error('descriptor declares no config schemas');
    for (const scope of ['install', 'run', 'snapshot'] as const) {
      const schema = z.fromJSONSchema(config[scope]);
      for (const fixture of [{}, valid, ...invalidCases]) {
        let accepted = true;
        try {
          parseAgyConfig(fixture, scope);
        } catch (error) {
          expect(error).toBeInstanceOf(InvalidProviderRunConfigError);
          accepted = false;
        }
        expect({ scope, fixture, accepted: schema.safeParse(fixture).success }).toEqual({
          scope,
          fixture,
          accepted,
        });
      }
    }
  });

  test('snapshot scope preserves portable fields and strips local-only fields', () => {
    const snapshot = parseAgyConfig(valid, 'snapshot');
    expect(snapshot).toEqual({
      model: 'gemini-3.8-flash-medium',
      effort: 'high',
      mode: 'accept-edits',
      sandbox: true,
      skipPermissions: true,
    });
    expect(snapshot).not.toHaveProperty('agyBinaryPath');
    expect(snapshot).not.toHaveProperty('agent');
    expect(snapshot).not.toHaveProperty('additionalDirectories');
    expect(snapshot).not.toHaveProperty('includeDefaultCustomizations');
  });

  test.each([
    [{ sandbox: 'yes' }, 'sandbox'],
    [{ effort: 'invalid-rung' }, 'effort'],
    [{ unknownKey: true }, 'unknownKey'],
  ])('an invalid setting is refused by name, never dropped: %j', (raw, fieldPath) => {
    expect(() => parseAgyConfig(raw)).toThrow(InvalidProviderRunConfigError);
    try {
      parseAgyConfig(raw);
    } catch (error) {
      expect((error as InvalidProviderRunConfigError).fieldPath).toBe(fieldPath);
    }
  });

  test('descriptor version stays derived from package.json', () => {
    expect(descriptor.version).toBe(pkg.version);
  });
});
