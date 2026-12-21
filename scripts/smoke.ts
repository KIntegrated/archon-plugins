// Starts each plugin's compiled executable for this machine from dist/ and checks its
// handshake over the plugin protocol. A provider answers `initialize` with its descriptor,
// the way `archon plugin add` checks a staged one: the id matches the executable's suffix,
// the version matches package.json, and the protocol is the vendored contract's. A forge
// plugin answers `metadata` with its metadata: the name matches the executable's suffix and
// the protocol is the forge contract's `z.literal(1)`. `archon plugin add` verifies a forge
// plugin's checksums but never starts it, so this smoke is the only execution check a forge
// plugin gets.
//
//   bun scripts/smoke.ts        # after bun scripts/build.ts
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { connectProvider } from '@archon/provider-contract/plugin';
import { PROVIDER_PLUGIN_PROTOCOL } from '@archon/provider-contract/plugin/wire';
import { distDir, hostTarget, listPlugins, releaseAsset, type Plugin } from './plugins';

let failed = false;

async function smokeProvider(plugin: Plugin, executable: string): Promise<void> {
  const child = spawn(executable, [], { stdio: ['pipe', 'pipe', 'inherit'] });
  const closed = new Promise(resolve => child.once('close', resolve));
  const client = await connectProvider({
    readable: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    writable: Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
  });
  const { id, version, protocol } = client.descriptor;
  const want = { id: plugin.id, version: plugin.version, protocol: PROVIDER_PLUGIN_PROTOCOL };
  const ok = id === want.id && version === want.version && protocol === want.protocol;
  console.log(
    `${ok ? 'ok  ' : 'FAIL'} ${plugin.executable} ${JSON.stringify({ id, version, protocol })}`
  );
  if (!ok) {
    console.error(`  expected ${JSON.stringify(want)}`);
    failed = true;
  }
  await client.close();
  await closed;
}

/** Runs a forge executable once with `args`, answers its one stdout JSON document. */
async function runForge(executable: string, args: string[]): Promise<Record<string, unknown>> {
  const child = spawn(executable, args, { stdio: ['pipe', 'pipe', 'inherit'] });
  child.stdin.end();
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    out += chunk;
  });
  const code = await new Promise(resolve => child.once('close', resolve));
  if (code !== 0) throw new Error(`${executable} ${args.join(' ')} exited ${code}`);
  return JSON.parse(out) as Record<string, unknown>;
}

async function smokeForge(plugin: Plugin, executable: string): Promise<void> {
  const metadata = await runForge(executable, ['metadata']);
  const got = { name: metadata.name, protocol: metadata.protocol };
  const want = { name: plugin.id, protocol: 1 };
  const ok = got.name === want.name && got.protocol === want.protocol;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${plugin.executable} ${JSON.stringify(got)}`);
  if (!ok) {
    console.error(`  expected ${JSON.stringify(want)}`);
    failed = true;
  }
}

for (const plugin of listPlugins()) {
  const executable = join(distDir, releaseAsset(plugin.executable, hostTarget()));
  if (plugin.kind === 'provider') await smokeProvider(plugin, executable);
  else await smokeForge(plugin, executable);
}
process.exit(failed ? 1 : 0);
