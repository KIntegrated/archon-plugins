// Owns vendor/forge and vendor/paths: a copy of Archon's @archon/forge and the @archon/paths
// it depends on, at one commit.
//
// Neither package is on npm yet, so a forge plugin built outside the Archon repository vendors
// them (Archon's docs, "Write a forge plugin", "Get the contract"). This script is the only
// writer of the copies: it extracts both packages from an Archon checkout with `git archive`,
// drops the packages' own tests and repo-relative scripts, and records the source commit in
// each VENDORED.json. `--check` rebuilds the copies from that recorded commit and fails when a
// tree on disk differs, so a hand edit cannot drift silently.
//
// The copy must come from the Archon tree the plugin is built against. The pin records
// upstream `dev`: the plugin's forgejo-specific host behavior (the `tea` credential fallback,
// plain-http host schemes) is provided by the host engine, not by the vendored contract, so
// the public upstream repository is the source CI checks the copy out from. Known difference:
// upstream's `attachment.put` base64 pattern refuses payloads above ~5.5M characters, and the
// plugin validates requests against this schema at its own boundary.
//
//   bun scripts/vendor-forge-contract.ts --ref upstream/dev --archon ../Archon
//   bun install   # the script replaces the package directories, dropping node_modules links
//   bun scripts/vendor-forge-contract.ts --check [--archon ../Archon]
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

const PACKAGES = [
  { path: 'packages/forge', dir: 'forge' },
  { path: 'packages/paths', dir: 'paths' },
] as const;

const repoRoot = resolve(import.meta.dir, '..');

interface VendorRecord {
  source: string;
  commit: string;
  ref: string;
  version: string;
}

function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function git(archon: string, args: string[]): Buffer {
  return execFileSync('git', ['-C', archon, ...args], { maxBuffer: 64 * 1024 * 1024 });
}

/** Extracts one package at `commit` into a fresh directory, already transformed. */
function extract(
  archon: string,
  commit: string,
  ref: string,
  source: string,
  pkg: (typeof PACKAGES)[number]
): string {
  const staging = mkdtempSync(join(tmpdir(), 'archon-forge-contract-'));
  // Archon's LICENSE travels with the copy: its MIT terms require the notice.
  const archive = git(archon, ['archive', '--format=tar', commit, pkg.path, 'LICENSE']);
  execFileSync('tar', ['-x', '-C', staging], { input: archive });
  const extracted = join(staging, pkg.path);
  renameSync(join(staging, 'LICENSE'), join(extracted, 'LICENSE'));
  for (const file of walk(extracted)) {
    if (file.endsWith('.test.ts')) rmSync(file);
  }
  const manifestPath = join(extracted, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
  // The packages' scripts and tests run against Archon's repo layout; the copies are libraries.
  delete manifest.scripts;
  delete manifest.devDependencies;
  delete manifest.testGroups;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(
    join(extracted, 'tsconfig.json'),
    `${JSON.stringify({ extends: '../../tsconfig.json', include: ['src/**/*', 'schema/*.json'] }, null, 2)}\n`
  );
  const record: VendorRecord = { source, commit, ref, version: String(manifest.version) };
  writeFileSync(join(extracted, 'VENDORED.json'), `${JSON.stringify(record, null, 2)}\n`);
  return extracted;
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    // `bun install` links the package's dependencies here; they are not part of the copy.
    if (name === 'node_modules') return [];
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

function snapshot(dir: string): Map<string, string> {
  return new Map(walk(dir).map(file => [relative(dir, file), readFileSync(file, 'utf8')]));
}

const archon = resolve(repoRoot, argValue('--archon') ?? '../Archon');

if (process.argv.includes('--check')) {
  let drifted = false;
  for (const pkg of PACKAGES) {
    const target = join(repoRoot, 'vendor', pkg.dir);
    const record = JSON.parse(readFileSync(join(target, 'VENDORED.json'), 'utf8')) as VendorRecord;
    const fresh = extract(archon, record.commit, record.ref, record.source, pkg);
    const want = snapshot(fresh);
    const have = snapshot(target);
    const drift = [...new Set([...want.keys(), ...have.keys()])].filter(
      file => want.get(file) !== have.get(file)
    );
    rmSync(resolve(fresh, '../..'), { recursive: true, force: true });
    if (drift.length > 0) {
      console.error(`vendor/${pkg.dir} differs from ${record.commit}:\n  ${drift.join('\n  ')}`);
      drifted = true;
    } else {
      console.log(`vendor/${pkg.dir} matches ${record.commit} (${record.ref})`);
    }
  }
  if (drifted) process.exit(1);
} else {
  const ref = argValue('--ref');
  if (!ref) {
    console.error(
      'usage: bun scripts/vendor-forge-contract.ts --ref <archon git ref> [--archon <path>] [--source <url>]'
    );
    process.exit(2);
  }
  const source = argValue('--source') ?? 'https://github.com/coleam00/Archon';
  const commit = git(archon, ['rev-parse', '--verify', `${ref}^{commit}`])
    .toString()
    .trim();
  for (const pkg of PACKAGES) {
    const target = join(repoRoot, 'vendor', pkg.dir);
    const fresh = extract(archon, commit, ref, source, pkg);
    rmSync(target, { recursive: true, force: true });
    cpSync(fresh, target, { recursive: true });
    rmSync(resolve(fresh, '../..'), { recursive: true, force: true });
    console.log(`vendored ${pkg.path} at ${commit} (${ref})`);
  }
}
