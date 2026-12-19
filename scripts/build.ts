// Compiles every plugin into dist/ under the asset name its release publishes.
//
//   bun scripts/build.ts                       # this machine's target
//   bun scripts/build.ts --target bun-linux-x64 --target bun-windows-x64
//   bun scripts/build.ts --all                 # every release target
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  compileCommand,
  distDir,
  hostTarget,
  listPlugins,
  RELEASE_TARGETS,
  releaseAsset,
} from './plugins';

const args = process.argv.slice(2);
const targets = args.includes('--all')
  ? [...RELEASE_TARGETS]
  : args.flatMap((arg, i) => (arg === '--target' ? [args[i + 1] ?? ''] : []));
if (targets.length === 0) targets.push(hostTarget());

mkdirSync(distDir, { recursive: true });
for (const plugin of listPlugins()) {
  for (const target of targets) {
    const outfile = join(distDir, releaseAsset(plugin.executable, target));
    const build = Bun.spawnSync(compileCommand(plugin.entry, outfile, target), {
      stdout: 'inherit',
      stderr: 'inherit',
    });
    if (build.exitCode !== 0) {
      console.error(`${plugin.dir}: compiling for ${target} failed`);
      process.exit(1);
    }
    console.log(`built ${outfile}`);
  }
}
