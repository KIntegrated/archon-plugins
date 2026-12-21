# archon-plugins

Provider and forge plugins for [Archon](https://github.com/coleam00/Archon). Archon's core does
not take new agent harnesses or forge integrations, so these ship as plugins.

| Plugin | Id | Integrates |
| --- | --- | --- |
| [`archon-provider-agy`](archon-provider-agy/) | `agy` | [Antigravity CLI](https://antigravity.google/product/antigravity-cli) |
| [`archon-provider-vibe`](archon-provider-vibe/) | `vibe` | [Mistral Vibe CLI](https://github.com/mistralai/mistral-vibe) |
| [`archon-forge-forgejo`](archon-forge-forgejo/) | `forgejo` | [Forgejo](https://forgejo.org/), [Codeberg](https://codeberg.org), [Gitea](https://about.gitea.com) |

## Install

```sh
archon plugin add KIntegrated/archon-plugins/archon-provider-agy@<tag>
archon plugin add KIntegrated/archon-plugins/archon-forge-forgejo@<tag>
```

Restart a running Archon server afterwards. A provider plugin does not install its agent's CLI;
each plugin's README says how to find it and configure it. A forge plugin is matched to a
repository by the remote's host — its metadata `hosts` plus your `forge.hosts` mappings — not
named in a workflow.

## Develop

```sh
bun install
bun run type-check
bun run test
bun run lint
```

Each plugin is a top-level `archon-provider-<id>` or `archon-forge-<id>` folder with its
`archon-plugin.json` at the root. `test-utils` holds helpers the plugins' tests share.

## The vendored contracts

`vendor/provider-contract` is Archon's `@archon/provider-contract` at one commit, recorded in
`VENDORED.json`, together with Archon's LICENSE. The contract is not on npm yet.
`scripts/vendor-contract.ts` is the only writer of the copy:

```sh
bun run vendor:contract -- --ref upstream/dev --archon ../Archon   # update the copy
bun run check:vendor -- --archon ../Archon                         # verify it
```

The contract's `PROVIDER_PLUGIN_PROTOCOL` must match the Archon host the plugins run on, so
update the copy together with the host.

`vendor/forge` and `vendor/paths` are Archon's `@archon/forge` and `@archon/paths` at one
commit, written only by `scripts/vendor-forge-contract.ts`. The pin records upstream
(`coleam00/Archon`) at an `upstream/dev` commit, so CI checks the copy out from the public
upstream repository. The forge plugin's forgejo-specific host behavior (the `tea` credential
fallback, plain-http host schemes) comes from the host engine, not from the vendored contract.
One known difference from a forked contract: upstream's `attachment.put` base64 pattern refuses
payloads above ~5.5M characters, and the plugin validates requests against the vendored schema
at its own boundary, so large attachments are refused until upstream carries a fix.

```sh
bun run vendor:forge -- --ref upstream/dev --archon ../Archon     # update the copies
bun install                                                       # restore workspace links
bun run check:forge -- --archon ../Archon                          # verify them
```

## Release

Push a `v*` tag, for example `git tag v0.1.0 && git push origin v0.1.0`.
[`.github/workflows/release.yml`](.github/workflows/release.yml) runs the checks, compiles every
plugin for Linux and macOS (x64 and arm64) and Windows (x64), starts each executable to
check its handshake (a provider's descriptor, a forge plugin's metadata), and publishes one
release with all the binaries and `checksums.txt`. Raise a plugin's `version` in its
`package.json` before tagging a release that changes it.

To build and check the binaries for this machine locally:

```sh
bun run build   # dist/<executable>-<os>-<arch>
bun run smoke
```

## License

[MIT](LICENSE), like Archon. The vendored contracts keep Archon's own
[LICENSE](vendor/provider-contract/LICENSE).
