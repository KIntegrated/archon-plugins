# archon-plugins

Archon plugins maintained outside the Archon repository. Archon's core does not take new
agent harnesses, so they ship here as installable provider plugins.

| Plugin | Kind | Provider id |
| --- | --- | --- |
| [`archon-provider-vibe`](archon-provider-vibe/) | provider | `vibe` (Mistral Vibe CLI) |

Each plugin is a top-level folder named after its executable, with its `archon-plugin.json`
at the folder root. Archon installs one by its subdirectory:
`archon plugin add <owner>/archon-plugins/archon-provider-vibe@<tag>`.

## The vendored contract

`vendor/provider-contract` is Archon's `@archon/provider-contract` at one commit. The
contract is not published to npm yet, and Archon's guide for community providers asks out-of-repo
plugins to vendor it. `scripts/vendor-contract.ts` is its only writer. `VENDORED.json` records
the source commit, and `bun run check:vendor` fails when the copy differs from that commit.

```sh
bun run vendor:contract -- --ref upstream/dev --archon ../Archon   # update the copy
bun run check:vendor -- --archon ../Archon                         # verify it
```

The contract's `PROVIDER_PLUGIN_PROTOCOL` must match the Archon host the plugins run on.
Update the copy together with the host.

## Checks

```sh
bun install
bun run type-check
bun run test
bun run lint
```

## Releasing a plugin

Follow Archon's [Publish a plugin](https://github.com/coleam00/Archon/blob/dev/packages/docs-web/src/content/docs/guides/publishing-plugins.md#provider-plugins).
Compile `<executable>-<os>-<arch>` assets from the tagged commit, write `checksums.txt`, and
attach both to the tag's GitHub release.
