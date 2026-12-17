# dsh-subagent-rescue

When a subagent runs out of quota mid-task, re-delegating redoes the work it already did — and not necessarily correctly. This plugin keeps it in its own session and continues on another provider/model.

## Why it exists

A subagent may already have read dozens of files, made hundreds of tool calls and written half of a ledger — and then the plan quota runs out, the upstream stops answering, or the model is retired. Re-delegating redoes that work: the same files are read again, the same conclusions are reached again, and the fresh child has to guess how to continue from half-written artifacts.

Rescue does not start over: it continues the same session on another provider/model. What it read, what it concluded, the parent/child registration and the `send_message` channel all stay; only new requests are billed on the new model.

## What it does

- **Rescue**: continue an interrupted subagent in its own session on another provider/model.
- **Model control**: a control beside the subagent composer. It records the route only — nothing is sent, nothing is activated, and it applies on the next run.
- **Tell the model**: the first request after a rescue sees `[model changed: …]`, so it knows the turns above were written by another model.

## Install

```shell
dsh plugin --profile web add https://github.com/deepestevan/dsh-subagent-rescue/archive/refs/tags/v1.0.4.tar.gz
```

Requires dsh >=0.2.2-rc.1 <0.4.0 (`engines.dsh`); verified on 0.3.0-rc.3. Restart `dsh web` afterwards: the host half and the client bundle both load at startup, so reloading the page does not change the version.

## Usage

Three ways in, from least work to most manual:

| Entry | How | When |
| --- | --- | --- |
| Subagent composer | pick provider/model in the control beside the input, then send a message in that same composer — the run starts only when the message is sent | you have the subagent session open |
| Main session, one sentence | "move that subagent to ollama-cloud/deepseek-v4.1-flash and finish the job"; the main session calls `subagent_rescue`: an ask-policy session asks you to approve, the danger-full-access preset runs it without a prompt | you are in the main session and do not want to look up a session id |
| Commands | `/subagent-model <id> <provider> <model>` records the route; `/subagent-rescue <id> <provider> <model>` switches and continues | scripts, or a host without the UI |

The first two are the everyday paths. The control only records a route; what actually starts the work is the message you send in the subagent composer — picking a model neither sends nor opens a turn.

The commands and the tool are the same capability without the UI. `/subagent-rescue --dry-run` is read-only: it shows which route the rescue would use and what the session already records, before anything runs.

## When it applies

| Situation | Symptom | What to do |
| --- | --- | --- |
| Quota exhausted | 429, `usage limit`, `GoUsageLimitError` | continue on a provider/model that still has quota |
| Upstream unreachable | connection reset, no response for a long time | continue on another provider |
| Model retired | the model is gone from the catalog | switch to one still available |

## How it works

- The route lives in the session's own `model/selection` event: `model.select()` writes it, the next step and any later cold resume read it.
- Reviving goes through `manager.materialize` plus `submitMaterialized`, the same path as the official cold resume, so the parent/child registration and settlement observation are rebuilt.
- The switch notice is an `agent/pre-step` hook this plugin installs — upstream only installs it for agents created by the web session, so subagents never had it.

## Limits

| Limit | Why |
| --- | --- |
| One-shot subagents | no continuation state to restore |
| Ordinary sessions | use the official model selector |
| Parent session gone | open the parent first, or leave `resumeParent` at its default |

## Security

- The endpoint writes a route only: it sends nothing, starts no turn, and leaves the new-session default alone.
- Only subagent sessions are accepted; ordinary sessions are refused. A model is checked against the catalog before anything is written.
- Tool calls run behind the approval gate: an ask-policy session needs your approval; under `never` (the danger-full-access preset) there is no prompt and the call runs directly.

## Tests

```shell
node test/run-all.mjs
```

Seven layers: pure functions, upstream contracts, runtime shape, the model-switch endpoint, the client half, loading the real package, and the structure of the three READMEs. The two layers that need an installed host skip themselves when none is found.

## License

MIT.
