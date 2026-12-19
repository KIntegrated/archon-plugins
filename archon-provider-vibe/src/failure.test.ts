import { describe, expect, test } from 'bun:test';
import { VibeProcessError, VibeProtocolError, VibeRpcError } from './app-server/rpc';
import { classifyStartError, classifyTurnError } from './failure';

describe('classifyTurnError', () => {
  test.each([
    ['rate_limit', 'rate_limited'],
    ['usage_limit', 'quota_exhausted'],
    ['invalid_api_key', 'auth'],
    ['sign_in_expired', 'auth'],
    ['credential_unavailable', 'transient'],
    ['invalid_model', 'misconfigured'],
    ['pricing_unavailable', 'misconfigured'],
    ['incomplete_stream', 'transient'],
    ['context_too_long', 'unknown'],
    ['a_code_newer_than_this_table', 'unknown'],
  ])('%s → %s', (code, expected) => {
    expect(classifyTurnError({ code, message: 'vendor words' }).class).toBe(expected as never);
  });

  test.each([
    [401, 'auth'],
    [402, 'quota_exhausted'],
    [429, 'rate_limited'],
    [503, 'overloaded'],
    [500, 'transient'],
    [400, 'transient'],
  ])('backend_error with HTTP %i → %s', (httpStatus, expected) => {
    const failure = classifyTurnError({
      code: 'backend_error',
      message: 'x',
      details: { httpStatus },
    });
    expect(failure.class).toBe(expected as never);
  });

  test('keeps the code and the vendor text as evidence, and never reads the text', () => {
    expect(
      classifyTurnError({ code: null, message: 'rate limit exceeded, invalid api key' })
    ).toEqual({
      class: 'unknown',
      evidence: 'rate limit exceeded, invalid api key',
    });
    expect(classifyTurnError({ code: 'refusal', message: 'no' }).evidence).toBe('refusal: no');
  });
});

describe('classifyStartError', () => {
  test('a missing resume target is sessionNotFound from the structured harness code only', () => {
    const missing = new VibeRpcError('session/resume', {
      code: 'not_found',
      message: 'Session not found: x',
      data: { harnessCode: 'session_not_found' },
    });
    expect(classifyStartError(missing)).toMatchObject({
      sessionNotFound: true,
      failure: { class: 'unknown' },
    });
    const otherNotFound = new VibeRpcError('session/resume', {
      code: 'not_found',
      message: 'Session not found',
    });
    expect(classifyStartError(otherNotFound).sessionNotFound).toBeUndefined();
  });

  test('refused parameters are the operator configuration', () => {
    const refused = new VibeRpcError('session/start', {
      code: 'invalid_params',
      message: 'Unknown model: x',
    });
    expect(classifyStartError(refused).failure).toEqual({
      class: 'misconfigured',
      evidence: 'session/start: invalid_params: Unknown model: x',
    });
  });

  test('a missing executable is misconfigured; a crash is transient; drift is misconfigured', () => {
    expect(
      classifyStartError(new VibeProcessError('spawn_failed', 'no', 'ENOENT')).failure.class
    ).toBe('misconfigured');
    expect(classifyStartError(new VibeProcessError('exited', 'gone')).failure.class).toBe(
      'transient'
    );
    expect(classifyStartError(new VibeProtocolError('drift')).failure.class).toBe('misconfigured');
  });
});
