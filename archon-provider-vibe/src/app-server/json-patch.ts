// Applies the patches vibe sends on `history/entryUpdated` and `session/updated`.
//
// Vibe's patches are RFC 6902 `add`, `replace` and `remove`, plus its own `append`, which
// extends a string (streamed text) or an array. An op or path this module cannot apply is a
// protocol drift: it throws `VibeProtocolError`, and the turn fails as misconfigured rather
// than silently projecting a stale entry.
import { VibeProtocolError } from './rpc';
import type { JsonPatchOp } from './wire';

type Container = Record<string, unknown> | unknown[];

function isContainer(value: unknown): value is Container {
  return typeof value === 'object' && value !== null;
}

function decodeSegment(segment: string): string {
  return segment.replaceAll('~1', '/').replaceAll('~0', '~');
}

function child(container: Container, key: string): unknown {
  return Array.isArray(container) ? container[Number(key)] : container[key];
}

export function applyPatch(target: Record<string, unknown>, ops: readonly JsonPatchOp[]): void {
  for (const op of ops) applyOp(target, op);
}

function applyOp(target: Record<string, unknown>, op: JsonPatchOp): void {
  if (!op.path.startsWith('/'))
    throw new VibeProtocolError(`patch path ${op.path} is not a pointer`);
  const segments = op.path.slice(1).split('/').map(decodeSegment);
  const last = segments.pop();
  if (last === undefined) throw new VibeProtocolError('patch targets the document root');
  let parent: unknown = target;
  for (const segment of segments) {
    if (!isContainer(parent)) throw new VibeProtocolError(`patch path ${op.path} does not resolve`);
    parent = child(parent, segment);
  }
  if (!isContainer(parent)) throw new VibeProtocolError(`patch path ${op.path} does not resolve`);
  switch (op.op) {
    case 'add':
    case 'replace':
      if (Array.isArray(parent)) {
        if (last === '-') parent.push(op.value);
        else if (op.op === 'add') parent.splice(Number(last), 0, op.value);
        else parent[Number(last)] = op.value;
      } else {
        parent[last] = op.value;
      }
      return;
    case 'remove':
      if (Array.isArray(parent)) parent.splice(Number(last), 1);
      else delete parent[last];
      return;
    case 'append': {
      const current = child(parent, last);
      let next: unknown;
      if (current === undefined || current === null) next = op.value;
      else if (typeof current === 'string' && typeof op.value === 'string')
        next = current + op.value;
      else if (Array.isArray(current))
        next = [...current, ...(Array.isArray(op.value) ? op.value : [op.value])];
      else throw new VibeProtocolError(`cannot append to ${op.path}`);
      if (Array.isArray(parent)) parent[Number(last)] = next;
      else parent[last] = next;
      return;
    }
    default:
      throw new VibeProtocolError(`unknown patch op ${op.op}`);
  }
}
