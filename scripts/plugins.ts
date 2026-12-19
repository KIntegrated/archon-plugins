// The workspace's plugins and how one is compiled. The build, the smoke test and the release
// workflow read the plugin list and the compile command from here.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const repoRoot = resolve(import.meta.dir, '..');
export const distDir = join(repoRoot, 'dist');

/** The release targets, as Bun's `--target` names them. */
export const RELEASE_TARGETS = [
  'bun-linux-x64',
  'bun-linux-arm64',
  'bun-windows-x64',
  'bun-darwin-x64',
  'bun-darwin-arm64',
] as const;

export interface Plugin {
  /** Folder name, such as `archon-provider-agy`. */
  dir: string;
  executable: string;
  /** The provider id the executable's suffix names. */
  id: string;
  version: string;
  entry: string;
}

export function listPlugins(): Plugin[] {
  return readdirSync(repoRoot)
    .filter(name => existsSync(join(repoRoot, name, 'archon-plugin.json')))
    .sort()
    .map(dir => {
      const manifest = readJson(join(repoRoot, dir, 'archon-plugin.json'));
      const pkg = readJson(join(repoRoot, dir, 'package.json'));
      const executable = String(manifest.executable);
      const prefix = 'archon-provider-';
      if (manifest.kind !== 'provider' || !executable.startsWith(prefix)) {
        throw new Error(`${dir}: expected a provider manifest with an ${prefix}<id> executable`);
      }
      return {
        dir,
        executable,
        id: executable.slice(prefix.length),
        version: String(pkg.version),
        entry: join(repoRoot, dir, 'src', 'plugin.ts'),
      };
    });
}

/**
 * The release asset Archon's `archon plugin add` downloads for `target`:
 * `<executable>-<os>-<arch>`, with `.exe` on Windows. This restates Archon's `releaseAsset`
 * (`packages/paths/src/release-asset.ts`), which the vendored contract does not carry.
 */
export function releaseAsset(executable: string, target: string): string {
  const match = /^bun-(darwin|linux|windows)-(x64|arm64)$/.exec(target);
  if (!match) throw new Error(`Unsupported release target: ${target}`);
  return `${executable}-${match[1]}-${match[2]}${match[1] === 'windows' ? '.exe' : ''}`;
}

/** The Bun target of the machine this runs on. */
export function hostTarget(): string {
  return `bun-${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`;
}

/**
 * The command that compiles a plugin. The executable loads no `.env` or `bunfig.toml` from
 * the directory it starts in: Archon starts it in a user's workspace, and agy's hooks run it
 * again there with `--hook-eval`.
 */
export function compileCommand(entry: string, outfile: string, target?: string): string[] {
  return [
    process.execPath,
    'build',
    '--compile',
    '--no-compile-autoload-dotenv',
    '--no-compile-autoload-bunfig',
    ...(target ? [`--target=${target}`] : []),
    entry,
    '--outfile',
    outfile,
  ];
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}
