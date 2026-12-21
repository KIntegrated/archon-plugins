# `archon-forge-forgejo`

Archon forge plugin for [Forgejo](https://forgejo.org/), [Codeberg](https://codeberg.org) and
[Gitea](https://about.gitea.com), through the v1 REST API. It resolves their repositories and
operates on pull requests, issues, checks, reviews, comments, labels and attachments for
`archon forge` and the workflows that call it.

## How it works

- Speaks Archon's forge plugin protocol over stdio: the host runs `archon-forge-forgejo
  metadata` to learn its hosts, capabilities and credential variables, and
  `archon-forge-forgejo op <operation>` with one JSON request on stdin per operation.
- Claims `codeberg.org` and `gitea.com`; self-hosted Forgejo/Gitea servers are mapped to the
  plugin under `forge.hosts` in `~/.archon/config.yaml`.
- Reads its credential from `FORGEJO_TOKEN`, `CODEBERG_TOKEN` or `GITEA_TOKEN`, or from the
  `tea` CLI's own login (`tea login add`) when no variable is set.
- Reaches a host over plain http when its `forge.hosts` entry declares `scheme: http`; every
  other host is https.
- Answers every read and write the version-1 forge contract declares except
  `pr.thread.resolve`, which it refuses as `unsupported_op`: Forgejo added that API on
  2026-10-31 (PR #14873) and no release carries it yet, so the plugin will not guess.

## Install

```sh
archon plugin add KIntegrated/archon-plugins/archon-forge-forgejo@<tag>
```

Restart a running Archon server afterwards. Map each self-hosted server to the plugin:

```yaml
forge:
  hosts:
    git.example.com:
      plugin: forgejo
      scheme: http        # omit for https
```

## Configuration

- `FORGEJO_TOKEN` (or `CODEBERG_TOKEN` / `GITEA_TOKEN`) in Archon's env file, or `tea login
  add` for the CLI fallback. `token_env` under `forge.hosts` overrides the variable per host.
- `scheme: http` under a `forge.hosts` entry for a plain-http instance on a LAN.

## Notes

- `repo.overview` answers an honest partial overview: repository facts, the acting account,
  the latest non-draft release (`null` when there is none), the open-issue and open-PR counts
  (trusted only when they add up to the unfiltered total), the issues assigned to the acting
  account, the open issues carrying a `bug` label when the repository has one, and the most
  recently updated open issues and pull requests. Stats the API cannot filter — unlabeled
  issues, drafts, review requests, merged/closed-since — are omitted, never guessed as zero.
  Counts are cross-checked or counted client-side because Forgejo builds differ in which
  filter params they honor (`type` accepts only `pulls`/`issues`; `labels` takes names on the
  API but ids on the web page).
- `pr.thread.resolve` is refused as `unsupported_op`: no Forgejo release has the resolve API
  yet (added on main 2026-10-31, PR #14873). Gitea hosts have it; the plugin does not answer
  it there either yet.
- A forge served under a URL path is not supported: a host claim is `host[:port]` with no path.
- Writes report their outcome (`applied`, `refused`, `outcome_unknown`, `verification_failed`)
  so the host knows whether a retry is safe.
