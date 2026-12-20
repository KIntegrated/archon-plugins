# `archon-provider-vibe`

Archon provider plugin for the [Mistral Vibe](https://github.com/mistralai/mistral-vibe) CLI.
Set `provider: vibe` on a workflow node, or as the default under `assistants`.

## How it works

The plugin drives `vibe-app-server`, the JSON-RPC server vibe's own terminal UI and desktop
app talk to. It does not use headless `vibe -p` or `vibe-acp`. Each Archon turn:

1. starts a dedicated `vibe-app-server` (client hooks are refused on vibe's shared server);
2. registers Archon's client hooks in `initialize` — the governance hooks are required and
   the connection is refused if vibe did not acknowledge one of them; the `post_llm` usage
   hook is best-effort, and a vibe that predates it is retried without it;
3. opens the session with `session/start` under a UUID Archon picks, or resumes it with
   `session/resume`, and runs one turn with `turn/start`;
4. projects vibe's history entries onto Archon events as they complete, then stops the
   session so vibe saves it (also when the turn failed or was cancelled), and reports the
   result.

## Usage and cost

Each turn's result reports token totals from the session's running usage, plus a
per-model-call breakdown (`tokens.calls`) collected from the `post_llm` client hook vibe
invokes after every model response. The breakdown is marked `callsPartial`: whether the
hooked calls cover the session's totals cannot be verified. A monetary `cost` is reported
only for models with prices in vibe's `config.toml` (`input_price` / `output_price` /
`cached_input_price`); an unpriced model reports no cost rather than $0.

Vibe stores sessions under its own home (`~/.vibe`), so the next turn's process resumes them
by id. Vibe keeps its own authentication, `config.toml`, agents and `AGENTS.md` handling;
the plugin passes only what a node asks for.

## Governance

| Archon | Vibe |
| --- | --- |
| `allowed_tools` / `denied_tools` | a `pre_tool` client hook that fails closed. A denied call closes as a refused `tool_call_update` with the policy's reason. |
| `hooks: PreToolUse` | `pre_tool`: deny, `updatedInput`, or `ask` (denied, since no one can approve inside a run) |
| `hooks: PostToolUse` | `post_tool`: `additionalContext`, or a block that replaces the tool's result |
| `hooks: UserPromptSubmit`, `SessionStart` | `pre_agent`, root session only. SessionStart applies to a new session's first turn only. |
| `hooks: Stop` | `post_agent`, root session only. A block makes the agent continue once per turn. |
| any other hook event | not applied; the turn reports a `vibe.hook_event_unsupported` warning |
| spend limit (`maxBudgetUsd`) | `maxPrice`. A model without prices is refused before any spend, because vibe treats it as free and would never stop it. |
| system prompt | `systemPrompt`: replaces vibe's product prompt. Vibe's core guidance and the project's `AGENTS.md` still apply. Vibe cannot extend its prompt, so an `appendSystemPrompt` becomes the prompt, as the contract allows. |
| effort | `reasoningEffort`, clamped to the levels the model lists (`thinkingLevels`) |
| turn messages | `turn/steer` into the running turn |

Tool rules match vibe's tool names in either form. `bash` matches the bare name;
`file_system.bash` or `file_system.*` match the namespaced name vibe reports.
`bash(git *)` and `read_file(src/)` narrow a rule by the call's command or path. Vibe reports
absolute paths; a relative path in a rule is resolved against the session's working directory.

## Failures

Every class comes from a structured vibe signal, never from message text:

| Vibe signal | Failure class |
| --- | --- |
| `invalid_api_key`, `sign_in_expired`, HTTP 401/403 | `auth` |
| `usage_limit`, HTTP 402 | `quota_exhausted` |
| `rate_limit`, HTTP 429 | `rate_limited` |
| HTTP 503/529 | `overloaded` |
| `backend_error`, `incomplete_stream`, `credential_unavailable`, a crashed server | `transient` |
| `price_limit` / `token_limit` budget stop | `budget_exceeded` |
| `invalid_model`, `pricing_unavailable`, a refused `session/start` parameter, a missing executable, protocol drift, unregistered hooks | `misconfigured` |
| `session/resume` with `harnessCode: session_not_found` | `unknown`, with `sessionNotFound: true` |
| anything else, or a code newer than the table | `unknown` |

## Configuration

Under `assistants.vibe` in `.archon/config.yaml`. Every key is optional, and an unknown key
is an error:

- `model`: a vibe model alias. Default: vibe's `active_model`. The user's default is never
  rewritten (`sessionOnly`).
- `approvalPolicy`: `ask`, `accept-edits`, `smart-approve` or `auto-approve`. Default:
  vibe's `default_approval_policy`. Archon answers no vibe approval prompt, so a call that
  would prompt is refused, and the turn warns `vibe.callback_unanswered`. For unattended runs
  use `auto-approve`, and govern tools with `allowed_tools` / `denied_tools`, which still
  apply.
- `agent`: a vibe agent (`~/.vibe/agents/<name>.toml`).
- `trustWorkspace`: default `true`. Without trust vibe skips the project's `AGENTS.md` and
  `.vibe/` config, and Archon's worktrees are folders vibe has never trusted. A folder the
  user marked untrusted stays untrusted, and the grant is never saved.
- `vibeAppServerPath`: path to `vibe-app-server`. Default: found on `PATH`.

Install vibe and sign in with `uv tool install mistral-vibe` and `vibe --setup`.
`archon doctor` checks the executable, its protocol version and the configured model.

## Known gaps

- **Ambient MCP servers, skills and plugins.** Vibe loads the user's own, and the app server
  has no per-session switch to suppress them. `mcp`, `skills` and `plugins` are therefore
  declared unsupported: a node that names one is refused before spend. A node that names
  none still sees the user's.
- **Background work is `unobserved`.** Vibe subagents and background shells are not
  followed as subtasks yet; the turn settles when vibe completes it.
- **No native tools, session fork or container execution.** Vibe supports client tools
  (`clientToolDefinitions`) and `session/fork`; this plugin does not implement them yet.

## Development

```sh
bun install              # at the repository root
bun run test             # unit tests, plus conformance against a scripted vibe-app-server
bun run build            # at the root: dist/archon-provider-vibe-<os>-<arch>, for this machine
```

`src/fixtures/fake-app-server.ts` replays frame shapes recorded from vibe 3.2.7.
`src/plugin.test.ts` compiles the executable and runs Archon's conformance suite over
stdio, the way the Archon host runs an installed plugin.
