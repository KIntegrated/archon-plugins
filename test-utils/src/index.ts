// Test helpers shared by the plugins in this workspace. Test-only: no plugin's `src/` outside
// a test imports it. `removeTempTree` and `trackTempRoots` follow Archon's
// `@archon/paths/test-utils`, which the plugins cannot import.
import { afterEach } from 'bun:test';
import { rm } from 'node:fs/promises';

const MAX_ATTEMPTS = 10;
const RETRY_DELAY_MS = 50;

/**
 * Codes meaning "something still holds this tree". Bun maps OS errors it cannot classify onto
 * `EFAULT`, so it is retried too.
 */
const TRANSIENT_CODES = new Set(['EBUSY', 'EMFILE', 'ENFILE', 'ENOTEMPTY', 'EPERM', 'EFAULT']);

/**
 * Removes a test temp tree, retrying while the OS still holds a handle inside it, such as one
 * a just-exited child left open. The retry is written out because Bun accepts `rm`'s
 * `maxRetries` and `retryDelay` options and ignores them. A tree that never comes free warns
 * instead of throwing: a passing test does not fail on cleanup, and the leak stays visible.
 */
export async function removeTempTree(path: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rm(path, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= MAX_ATTEMPTS || code === undefined || !TRANSIENT_CODES.has(code)) {
        console.warn(`temp cleanup failed for ${path}: ${String(error)}`);
        return;
      }
      await Bun.sleep(RETRY_DELAY_MS);
    }
  }
}

/** Returns a tracker: every root passed to it is removed after the test that made it. */
export function trackTempRoots(): (root: string) => string {
  const roots: string[] = [];
  afterEach(async () => {
    for (const root of roots.splice(0)) await removeTempTree(root);
  });
  return root => {
    roots.push(root);
    return root;
  };
}
