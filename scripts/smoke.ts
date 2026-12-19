// Starts each plugin's compiled executable for this machine from dist/ and checks its
// descriptor over the plugin protocol, the way `archon plugin add` checks a staged one: the
// id matches the executable's suffix, the version matches package.json, and the protocol is
// the vendored contract's.
//
//   bun scripts/smoke.ts        # after bun scripts/build.ts
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { connectProvider } from '@archon/provider-contract/plugin';
import { PROVIDER_PLUGIN_PROTOCOL } from '@archon/provider-contract/plugin/wire';
import { distDir, hostTarget, listPlugins, releaseAsset } from './plugins';

let failed = false;
for (const plugin of listPlugins()) {
  const executable = join(distDir, releaseAsset(plugin.executable, hostTarget()));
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
process.exit(failed ? 1 : 0);
