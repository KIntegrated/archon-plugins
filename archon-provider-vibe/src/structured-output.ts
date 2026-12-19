// Best-effort structured output: vibe has no output-schema option, so the schema travels in
// the prompt and the reply is parsed. Archon validates the value against the schema and, on a
// miss, asks again in the same session (`structuredOutputCorrection: 'same-session'`).

export function withSchemaInstructions(prompt: string, schema: Record<string, unknown>): string {
  return `${prompt}

When you have finished, reply with one JSON value that matches this JSON Schema, and nothing else: no prose, no code fence.

${JSON.stringify(schema, null, 2)}`;
}

function tryParse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/** The JSON value a reply carries: the whole reply, a fenced block, or the outermost object. */
export function parseStructuredReply(reply: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = reply.trim();
  const whole = tryParse(trimmed);
  if (whole.ok) return whole;
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n\s*```/.exec(trimmed);
  if (fenced?.[1]) {
    const inner = tryParse(fenced[1]);
    if (inner.ok) return inner;
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  return start >= 0 && end > start ? tryParse(trimmed.slice(start, end + 1)) : { ok: false };
}
