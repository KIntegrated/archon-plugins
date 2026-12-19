// Owns vendor/provider-contract: a copy of Archon's @archon/provider-contract at one commit.
//
// The contract is not on npm yet, so plugins built outside the Archon repository vendor it
// (packages/docs-web/.../adding-a-community-provider.mdx, "Prove conformance"). This script is
// the only writer of the copy: it extracts the package from an Archon checkout with
// `git archive`, drops the package's own tests and repo-relative scripts, and records the
// source commit in VENDORED.json. `--check` rebuilds the copy from that recorded commit and
// fails when the tree on disk differs, so a hand edit cannot drift silently.
//
//   bun scripts/vendor-contract.ts --ref upstream/dev [--archon ../Archon]
//   bun scripts/vendor-contract.ts --check [--archon ../Archon]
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

const PACKAGE_PATH = 'packages/provider-contract';
const repoRoot = resolve(import.meta.dir, '..');
const target = join(repoRoot, 'vendor', 'provider-contract');
const recordPath = join(target, 'VENDORED.json');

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

/** Extracts the contract package at `commit` into a fresh directory, already transformed. */
function extract(archon: string, commit: string, ref: string): string {
  const staging = mkdtempSync(join(tmpdir(), 'archon-contract-'));
  // Archon's LICENSE travels with the copy: its MIT terms require the notice.
  const archive = git(archon, ['archive', '--format=tar', commit, PACKAGE_PATH, 'LICENSE']);
  execFileSync('tar', ['-x', '-C', staging], { input: archive });
  const extracted = join(staging, PACKAGE_PATH);
  renameSync(join(staging, 'LICENSE'), join(extracted, 'LICENSE'));
  for (const file of walk(extracted)) {
    if (file.endsWith('.test.ts')) rmSync(file);
  }
  const manifestPath = join(extracted, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
  // The package's scripts and tests run against Archon's repo layout; the copy is a library.
  delete manifest.scripts;
  delete manifest.devDependencies;
  delete manifest.testGroups;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(
    join(extracted, 'tsconfig.json'),
    `${JSON.stringify({ extends: '../../tsconfig.json', include: ['src/**/*', 'schema/*.json'] }, null, 2)}\n`
  );
  const record: VendorRecord = {
    source: 'https://github.com/coleam00/Archon',
    commit,
    ref,
    version: String(manifest.version),
  };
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
  const record = JSON.parse(readFileSync(recordPath, 'utf8')) as VendorRecord;
  const fresh = extract(archon, record.commit, record.ref);
  const want = snapshot(fresh);
  const have = snapshot(target);
  const drift = [...new Set([...want.keys(), ...have.keys()])].filter(
    file => want.get(file) !== have.get(file)
  );
  rmSync(resolve(fresh, '../..'), { recursive: true, force: true });
  if (drift.length > 0) {
    console.error(
      `vendor/provider-contract differs from ${record.commit}:\n  ${drift.join('\n  ')}`
    );
    process.exit(1);
  }
  console.log(`vendor/provider-contract matches ${record.commit} (${record.ref})`);
} else {
  const ref = argValue('--ref');
  if (!ref) {
    console.error('usage: bun scripts/vendor-contract.ts --ref <archon git ref> [--archon <path>]');
    process.exit(2);
  }
  const commit = git(archon, ['rev-parse', '--verify', `${ref}^{commit}`])
    .toString()
    .trim();
  const fresh = extract(archon, commit, ref);
  rmSync(target, { recursive: true, force: true });
  cpSync(fresh, target, { recursive: true });
  rmSync(resolve(fresh, '../..'), { recursive: true, force: true });
  console.log(`vendored ${PACKAGE_PATH} at ${commit} (${ref})`);
}
