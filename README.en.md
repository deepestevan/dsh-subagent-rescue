# dsh-subagent-rescue

Continue a stopped subagent on another provider/model, and switch a subagent session's model from its own composer.

## What it does

- **Rescue**: when a subagent dies on an exhausted plan, an unreachable upstream, a 429, or a timeout, continue it inside its own session on a different provider/model. The files it read, the conclusions it reached and the whole context stay; so does the parent/child registration, so `send_message` keeps working.
- **Model switch**: a control beside the subagent composer. Picking a model only records the route — nothing is sent, nothing is activated; it applies on the next run.
- **Switch notice**: the subagent's next request sees a `[model changed: …]` line in its history, so it knows the turns above came from another model.

## Compatibility

Verified on dsh 0.2.2-rc.5. It relies on four host behaviours: `subagents.requireManager().materialize`, `manager.submitMaterialized`, `agent.model.select`, and the `model/selection` event. After upgrading the rc, run `node test/run-all.mjs`, then self-check with `/subagent-rescue <id> --dry-run`.

## Install

```shell
dsh plugin --profile web add file:<path-to>/dsh-subagent-rescue-1.0.1.tgz
```

Restart `dsh web` afterwards: the host half loads at startup, and the client bundle is read into memory at startup too, so reloading the page does not change the version.

## Usage

```text
tool     subagent_rescue { session_id, provider, model, reasoning_effort?, prompt?, wait?, dry_run? }
command  /subagent-rescue <sessionId> <provider> <model> [effort] [--dry-run] [--nowait] [--prompt-file <path>]
command  /subagent-model <sessionId> <provider> <model> [effort]
```

`subagent_rescue` asks for approval; `dry_run` is read-only and neither restores nor delivers. `/subagent-model` and the composer control write the route only.

## When it applies

| Failure | Symptom | What to do next |
| --- | --- | --- |
| Plan exhausted | 429, `usage limit`, `GoUsageLimitError` | continue on a provider/model that still has quota |
| Upstream unreachable | connection reset, no response for a long time | continue on another provider |
| Stream cut | the turn ends in error or aborted, work only half done | continue on the same or another model |
| Model retired | the model is gone from the catalog | switch to one that is still available |

## Limits

| Not supported | Why |
| --- | --- |
| One-shot subagents (`mode=one-shot`) | no continuation state to restore |
| Ordinary sessions | use the official model selector |
| Subagent sessions without `parentSession` | the parent/child registration cannot be rebuilt |
| provider/model missing from the catalog | rejected before anything is written |
| A session write lock held by another instance | the host refuses; quit that instance first |
| Parent session gone and `resumeParent: false` | there is no root to attach to |

## How it works

- The only record of a route is the session's `model/selection` event: `model.select()` writes it, the next step and any cold resume read it. Passing `agentOptions` on resume is not enough to change the model — once a session has run a request, the recorded route wins.
- Reviving goes through `manager.materialize` plus `submitMaterialized`, the same path as the official cold resume: `agents.resume`, the parent/child registration and settlement observation all happen inside.
- The switch notice is an `agent/pre-step` hook this plugin installs; upstream only installs it for agents created by the web session controller, so subagents never had it.

## Scope next to other plugins

| Plugin | Responsibility | With this plugin |
| --- | --- | --- |
| `dsh-subagent-model-picker` | default model for subagents started later in a session | complementary; its control appears next to ours |
| `dsh-model-dispatch` | a route lock per subagent, immutable once locked | mutually exclusive, do not install both |
| `dsh-subagent-model-badge`, `dsh-plugin-subagent-model-route` | read-only display of the route a subagent runs on | duplicate display, one is enough |
| `dsh-subagent-hub`, `dsh-subagent-model-scope` | allow-list gates for subagent models | orthogonal, can be combined |
| `@jayyuen66/dsh-session-rescue` | turn-level recovery for root sessions | different target: it does not handle subagents |

## Security

- The endpoint writes a route only: it sends nothing, starts no turn, and leaves the new-session default alone.
- Only sessions with `origin=subagent` and `mode=continuable` are accepted; ordinary sessions are refused.
- A model is validated through `llm.resolveCallConfig` before anything is written; an unavailable model never reaches the log.
- Tool calls pass the `tools/pre-execute` approval gate; nothing runs without approval.

## Tests

```shell
node test/run-all.mjs
```

Six layers: pure functions, upstream contracts, runtime shape, the model-switch endpoint, the client half, and loading the real package. The two layers that need an installed host skip themselves when none is found.

## License

MIT.
