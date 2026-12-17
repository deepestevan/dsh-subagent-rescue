# Changelog

## 1.0.4

Runs on dsh 0.3.0-rc.3. No configuration change.

| Area | Before | Now |
| --- | --- | --- |
| Host compatibility | `engines.dsh` declared `>=0.2.2-rc.1 <0.3.0` | `>=0.2.2-rc.1 <0.4.0`; rescue and model switching re-checked against 0.3.0-rc.3 |
| Rescue approval gate | the ask was handed to the host, but on 0.3.0-rc.3 an approval policy of `never` (the danger-full-access preset) rejects every ask before any prompt appears, so the tool could never run in that preset | the gate reads the session policy: `ask` still prompts, `never` runs the rescue directly, matching the preset's no-prompt stance |
| Rescue in a full subagent tree | `materialize` left `maintenance` unset | passes `maintenance: false`: the revived child holds a capacity slot and emits lifecycle events like a normal cold resume. Maintenance mode (used when picking a model) does neither and refuses to accept a message |
| Checks | contract probe asserted 0.2.2-rc.5 source spellings | follows 0.3.0-rc.3 shapes (`sessions` service now in `dsh-session-store`, `restorationOptions`, `agents.resume`) |

## 1.0.2

Marketplace-ready package metadata, plus one README correction. No configuration change.

| Area | Before | Now |
| --- | --- | --- |
| Package compatibility | no `engines.dsh`, so the package looked installable on hosts it cannot run on | declares `>=0.2.2-rc.1 <0.3.0`; the plugin index and the installer both read it |
| README, all three languages | a route-lock conflict with another plugin was listed as a limit | removed: plugin-to-plugin compatibility is not this plugin's promise |
| Install instructions | pointed at the v1.0.1 archive | point at v1.0.2 |

## 1.0.1

Fixes the model control so it can load the catalog. No configuration change.

| Area | Before | Now |
| --- | --- | --- |
| Client control | opening the menu failed with `cannot get property "remote.session" without inject` | the client declares `remote.session` and lists models |
| Error copy | a failed catalog load was reported as "switch failed" | loading failures carry their own message |
| Package | README and LICENSE were not shipped | `README*`, `LICENSE` and this file are part of the package |

Restart `dsh web` after installing: the client bundle is read into memory at startup, so reloading the page alone keeps the old bytes.

## 1.0.0

First published version: rescue for stopped subagents, plus a model control inside subagent sessions. No configuration required.

| Capability | Behaviour |
| --- | --- |
| Rescue | revive a continuable subagent on another provider/model, keeping its context, its tool history and the parent/child registration |
| Model control | choose provider, model and reasoning effort beside the subagent composer; the route is recorded, nothing is sent or started |
| Switch notice | the subagent's next request sees a `[model changed: …]` line describing the route change |
| Entry points | `subagent_rescue` tool (approval-gated), `/subagent-rescue`, `/subagent-model`, and `POST /dsh-subagent-rescue/model` |

The route is written as the session's `model/selection` event, which is what the host reads on the next step and on any later cold resume.
