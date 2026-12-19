// The compiled executable over Archon's provider plugin protocol: the same conformance
// suite as in process, through `connectProvider` on the child's stdio, the way the Archon
// host runs an installed plugin.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { runProviderConformance } from '@archon/provider-contract/conformance';
import { connectProvider } from '@archon/provider-contract/plugin';
import { descriptor } from './descriptor';

const FAKE = join(import.meta.dir, 'fixtures', 'fake-app-server.ts');
const root = mkdtempSync(join(tmpdir(), 'archon-provider-vibe-'));
const executable = join(root, 'archon-provider-vibe');
const home = join(root, 'home');

beforeAll(() => {
  const build = Bun.spawnSync([
    'bun',
    'build',
    '--compile',
    '--no-compile-autoload-dotenv',
    '--no-compile-autoload-bunfig',
    join(import.meta.dir, 'plugin.ts'),
    '--outfile',
    executable,
  ]);
  if (build.exitCode !== 0) throw new Error(build.stderr.toString());
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

test('the executable serves the descriptor and passes conformance over stdio', async () => {
  const child = spawn(executable, [], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, FAKE_VIBE_HOME: home },
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  const client = await connectProvider({
    readable: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    writable: Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
  });
  try {
    expect(client.getCapabilities()).toEqual(descriptor.capabilities);
    const assistantConfig = { vibeAppServerPath: FAKE };
    const violations = await runProviderConformance({
      capabilities: client.getCapabilities(),
      turns: [
        {
          name: 'reply',
          run: () => client.sendQuery('hello', root, undefined, { assistantConfig }),
        },
      ],
      toolTurn: {
        name: 'two tool calls, one interrupted',
        run: () => client.sendQuery('tool', root, undefined, { assistantConfig }),
      },
      failureCases: [
        {
          name: 'auth',
          expected: 'auth',
          evidence: 'HTTP 401',
          run: () => client.sendQuery('auth-fail', root, undefined, { assistantConfig }),
        },
      ],
    });
    expect(violations).toEqual([]);
  } finally {
    await client.close();
    await closed;
  }
}, 60_000);
