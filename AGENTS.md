# Working on archon-plugins

This repository holds provider and forge plugins for [Archon](https://github.com/coleam00/Archon):
agent harnesses and forge integrations that upstream Archon does not take into its core. Each
one is a separate executable that Archon starts and talks to over stdio. This file is the
guidance for anyone working here, whether a person or a coding agent. User-facing documentation
lives in `README.md` and in each plugin's own README.

## How this repository corresponds to Archon

| Here | In Archon |
| --- | --- |
| `vendor/provider-contract/` | `packages/provider-contract/` at the commit in `VENDORED.json` |
| `vendor/forge/`, `vendor/paths/` | `packages/forge/`, `packages/paths/` at the commit in `VENDORED.json` |
| `archon-provider-<id>/src/plugin.ts` (`serveProvider`) | the host's `connectProvider`, which starts the installed executable per session |
| `archon-forge-<id>/src/plugin.ts` (`metadata`, `op <operation>`) | the host's forge dispatch, which starts the installed executable per operation |
| `archon-plugin.json` | the manifest `archon plugin add` reads from the tagged commit |
| `descriptor.ts` (id, version, capabilities, config schemas) | what the host validates at install time and records in the receipt |
| `assistants.<id>` parsing (`config.ts`) | the `assistants:` block of `~/.archon/config.yaml` or a repo's `.archon/config.yaml`; the host hands it to the plugin to validate |
| `capabilities.ts` | the engine's capability checks before it dispatches a node |
| `scripts/plugins.ts` `releaseAsset` | Archon's `packages/paths/src/release-asset.ts` (restated, because the contract does not carry it) |

Archon's documentation is the authority for the plugin model. Read these in an Archon checkout
before changing a plugin's boundary:

- `packages/docs-web/src/content/docs/contributing/adding-a-community-provider.mdx`: covers `serveProvider`,
  descriptors, config schemas, the stream rules and conformance.
- `packages/docs-web/src/content/docs/guides/publishing-plugins.md#provider-plugins`: covers manifests,
  release assets, `checksums.txt`, receipts and companion files.
- `packages/docs-web/src/content/docs/contributing/writing-a-forge-plugin.md`: covers the forge
  plugin protocol (`metadata`, `op <operation>`), the contract, conformance and host matching.
- `packages/provider-contract/README.md`, and the contract source itself.
- Archon's `AGENTS.md`: its provider-boundary rules apply here unchanged (see below).

Local checkouts:

- `../Archon` is an Archon checkout tracking `upstream/dev`, currently on the fork's
  `integration/prod-*` branch. Other agents may be working in it, so read it and leave it alone.
  The forge contract is vendored from upstream `dev`, not from the fork's integration branch;
  the plugin's forgejo-specific host behavior (the `tea` credential fallback, plain-http host
  schemes) comes from the host engine, not from the vendored contract.
- `../archon-agy-forgejo` is the production install's worktree, a fork branch
  `rebuild/prod-*`. Its contract differs from upstream only in listing `agy` as a maintained
  provider. A maintained id cannot be installed from another repository, so the `agy` plugin
  installs only on a host that does not maintain `agy` itself.

### The protocol version is the coupling

`PROVIDER_PLUGIN_PROTOCOL` in the vendored contract must equal the one in the Archon host that
runs the plugins. A plugin built against another protocol installs as `unavailable` (see
`archon plugin list`). When the host moves:

```sh
bun run vendor:contract -- --ref upstream/dev --archon ../Archon   # rewrite the copy
bun run check:vendor -- --archon ../Archon                         # verify it
```

`scripts/vendor-contract.ts` is the only writer of `vendor/provider-contract`. Never edit the
copy by hand: `check:vendor` (run in CI too) rebuilds it from the recorded commit and fails on
any difference. After re-vendoring, run every check, raise the version of each plugin whose
behaviour changes, and release.

### The forge contract is pinned to upstream dev

`vendor/forge` and `vendor/paths` are written only by `scripts/vendor-forge-contract.ts`, which
extracts both packages from one Archon commit and records it, with the source repository, in
each `VENDORED.json`. The pin records upstream (`coleam00/Archon`) at an `upstream/dev` commit,
so CI checks the copy out from the public upstream repository. The plugin's forgejo-specific
host behavior — the `tea` credential fallback and plain-http host schemes — is provided by the
host engine, not by the vendored contract; a host without them still runs the plugin, it simply
never passes `ARCHON_FORGE_PLAIN_HTTP_HOSTS` or falls back to `tea`.

One known difference from the fork's contract: upstream's `attachment.put` base64 pattern
refuses payloads above ~5.5M characters, where the fork's accepted them. The plugin validates
every request against the vendored schema at its own boundary, so large attachments are refused
until upstream carries the fix; the vendored copy cannot be patched by hand (`check:forge`
fails on any difference).

```sh
bun run vendor:forge -- --ref upstream/dev --archon ../Archon     # rewrite the copies
bun install                                                       # restore workspace links
bun run check:forge -- --archon ../Archon                          # verify them
```

Re-vendor when upstream dev moves the contract, and re-run the forgejo plugin's tests: its
request and response schemas come from the vendored copy. Run `bun install` after re-vendoring:
the script replaces the package directories, which drops their `node_modules` links.

## Layout

```
package.json            Bun workspace: vendor/*, archon-provider-*, archon-forge-*, test-utils
scripts/plugins.ts      plugin discovery (both kinds), release targets, asset names, the compile command
scripts/build.ts        compiles every plugin into dist/<executable>-<os>-<arch>
scripts/smoke.ts        starts each compiled executable and checks its handshake
scripts/vendor-contract.ts      owns vendor/provider-contract
scripts/vendor-forge-contract.ts owns vendor/forge and vendor/paths
test-utils/             helpers the plugins' tests share (temp-tree cleanup); test-only
archon-provider-<id>/
  archon-plugin.json    manifest: kind provider, executable archon-provider-<id>
  package.json          @archon-plugins/provider-<id>; its version is the descriptor's version
  src/plugin.ts         the executable's entry: serveProvider({ descriptor, create })
  src/descriptor.ts     id, version, capabilities, config schemas
  src/provider.ts       IAgentProvider: sendQuery, checkCredential, listModels, diagnose
  src/fixtures/         a scripted fake of the agent's CLI or server, for tests
archon-forge-<id>/
  archon-plugin.json    manifest: kind forge, executable archon-forge-<id>
  package.json          @archon-plugins/forge-<id>
  src/plugin.ts         the executable's entry: metadata, then op <operation> over stdin/stdout
  src/operations.ts     the plugin metadata and the operation handlers
  src/api.ts            the forge's REST client, with a fetch injected for tests
```

A plugin is any top-level folder with an `archon-plugin.json`. The build, smoke test and
release workflow all find plugins through `listPlugins()`, so adding a folder is enough to
include it. The executable's suffix is the plugin id (`archon-provider-vibe` → `vibe`,
`archon-forge-forgejo` → `forgejo`), and the handshake must return that id: the provider
descriptor's `id`, the forge metadata's `name`.

## Setup and checks

Requires Bun (CI pins its version in `.github/workflows/release.yml`).

```sh
bun install
bun run type-check
bun run test          # every plugin's tests
bun run lint          # Biome; `bun x biome check --write <files>` formats
bun run check:vendor -- --archon ../Archon
bun run check:forge -- --archon ../Archon
```

Run one plugin's tests with `bun test src` inside its folder, or one file with
`bun test src/<file>.test.ts`. Biome formats the code (two spaces, width 100, single quotes)
and skips `vendor/`. Format what you change before committing.

To try the release binaries for this machine:

```sh
bun run build         # dist/<executable>-<os>-<arch>
bun run smoke         # provider descriptor, or forge metadata, as the host checks them
```

## Install, and what the host does with a plugin

The official path is the only install path:

```sh
archon plugin add KIntegrated/archon-plugins/archon-provider-<id>@<tag>
archon plugin add KIntegrated/archon-plugins/archon-forge-<id>@<tag>
archon plugin list
archon plugin update KIntegrated/archon-plugins/archon-provider-<id>@<tag>
archon plugin remove KIntegrated/archon-plugins/archon-provider-<id>
```

The install downloads the release asset for the host's platform, verifies it against
`checksums.txt`, starts it to validate the descriptor, and writes the executable and a receipt
under `~/.archon/plugins/`. Never copy an executable there by hand: the host only trusts files a
receipt names. Restart a running Archon server after an install, update or remove; a new CLI
process sees the change immediately. A workflow then names the id in `provider:`, and settings
go under `assistants.<id>`.

A forge plugin installs the same way, but `archon plugin add` verifies its checksums without
starting it, and the host matches it to a repository by the remote's host, not by a workflow
field: the plugin's metadata `hosts` plus the operator's `forge.hosts` mappings decide which
plugin serves a remote. Two forge plugins that claim one host, or share a name, fail discovery.
A source checkout's bundled forge plugins replace an installed executable of the same name, so
the in-tree copy must be removed from the fork before the installed plugin takes over there.

A plugin does not install its agent's CLI. The operator installs the CLI and signs in to it;
each plugin's README says how.

## Releasing

1. Raise the `version` in `package.json` of each plugin whose behaviour changed. A provider's
   descriptor reads it and the smoke test checks they agree; a forge plugin's metadata carries
   its own `version` field, separate from the package version.
2. Commit, push `main`, and let CI pass.
3. Tag and push: `git tag vX.Y.Z && git push origin vX.Y.Z`.

The release workflow runs the checks and compiles every plugin for Linux and macOS
(x64 and arm64) and Windows (x64), on each OS's own runner. It smoke-tests the executables and
publishes one release with all the assets and `checksums.txt`. Every plugin ships in every
release, because `archon plugin add` without `@tag` installs from the latest release. A tag
is a release of the whole repository, not of one plugin.

## Provider rules

These come from Archon's `AGENTS.md` and the contract. A plugin that breaks one is wrong even
when its tests pass.

- **The stream contract.** Every turn that completes normally ends with `result` and then
  `settled`. A cancelled turn emits neither. The optional `session` chunk comes before the first
  `result`. A failure to start or open a session is still a `result` with `isError` and a
  `failure`, followed by `settled`; it is never an exception thrown out of the stream.
  Conformance (`runProviderConformance`) checks this mechanically.
- **Failure classes come from structured signals.** Use exit codes, typed error codes, HTTP
  statuses, and an RPC error's code or `data`, never message text. The vendor's text is kept
  only as `evidence`. A code the plugin does not know is `unknown`, not a guess. A missing
  resume target is `sessionNotFound: true` with class `unknown`, taken from a structured
  signal.
- **Capabilities are promises.** Declare a capability only if the plugin enforces it. If the
  agent cannot honour a request (a spend limit on an unpriced model, a hook the agent did not
  register), refuse it as `misconfigured` before any spend rather than run without the limit.
  If the agent cannot turn off its ambient MCP servers, skills or plugins, declare them
  unsupported so the engine refuses nodes that name them.
- **Governance fails closed.** Tool policy (`allowed_tools` / `denied_tools`) must be enforced
  by a channel that blocks when it cannot answer. A denied call reaches Archon as a refused
  `tool_call_update` with the policy's reason.
- **Preserve the agent's native configuration.** Keep the user's own sign-in, config file,
  agents, hooks and `AGENTS.md` handling. Never replace the agent's home directory or rewrite
  its default config. Session-only settings must stay session-only.
- **Settings are strict.** An unknown or invalid key under `assistants.<id>` is an error that
  names `assistants.<id>.<key>`; it is never dropped. Settings that only make sense on one
  machine (executable paths) are `localFields`, kept out of run snapshots.
- **Logs and stderr.** stdout carries protocol frames only. Never log credentials, tokens or
  message text. Drain the agent's stderr rather than forward it, because it can carry user
  content.
- **Processes.** A plugin starts its agent's process per turn (or per call) and must leave
  none behind, whether the turn completes, fails, is cancelled, or the caller stops reading.
  Stop only processes the plugin started.

## Tests

- **Fake agents.** Each plugin tests against a scripted fake in `src/fixtures/`, picked from
  the prompt or from environment variables. Make it a faithful copy of frames recorded from
  the real CLI, including behaviour that matters to correctness, such as when the agent saves
  a session. A fake more lenient than the agent hides bugs.
- **Conformance in process.** Run Archon's conformance suite against the provider in process,
  with one failure case per failure class the plugin claims to map.
- **Conformance over stdio.** `src/plugin.test.ts` compiles the executable and runs
  conformance through `connectProvider` on the child's stdio, the way the host does.
- **Unit tests** cover the pure mappings: failure classes, tool rules, hook answers, and
  the projection of the agent's events.
- **Forge plugins** test against an injected fake `fetch` of the forge's REST API, run the
  contract's conformance runners (`@archon/forge/conformance`), and dispatch operations
  through `discoverPlugins`/`dispatchForge` in `src/plugin.test.ts`, the way the host does.
- **Checking a test.** Before trusting a new test, undo the fix it protects and see the test
  fail.
- **Temp trees.** Remove them with `@archon-plugins/test-utils`, not a bare `rm`.

**Driving the real CLIs.** The agents are installed and signed in on the development machine,
and you may drive them during development: a live turn proves what a fake cannot, such as the
real tool names, the real error codes, and whether guidance files load. Keep live probes and
their workspaces in a scratch directory, not in this repository. Live runs cost real usage, so
keep prompts small and models cheap.

## Adding a plugin

1. Read Archon's community-provider guide — or, for a forge plugin, its
   `writing-a-forge-plugin.md` guide — and an existing plugin here. Model a new one on
   whichever has the closer transport: `archon-provider-agy` speaks ACP to `agy acp --stdio`,
   `archon-provider-vibe` speaks JSON-RPC to `vibe-app-server`, and `archon-forge-forgejo`
   speaks the forge contract's one-request-per-process protocol to a REST API.
2. Prefer the agent's richest structured interface: an RPC server with typed errors, hooks and
   sessions. A headless `-p` mode leaves failures to be parsed from prose.
3. Create `archon-provider-<id>/` or `archon-forge-<id>/` with the files in the layout above,
   depending on `@archon/provider-contract: workspace:*` or `@archon/forge: workspace:*`.
4. Write the fake, the conformance tests and the README, which covers what it maps, the
   failure table, the settings and the known gaps.
5. Add a row to the table in `README.md`.

## Git

- `main` is the release branch and the default. Keep commits focused, and describe the
  behaviour a change fixes or adds, not the edit.
- Do not commit `dist/`, `node_modules/` or live-probe output.
- Never force-push `main` or move a published tag: installed receipts record a tag's commit.
