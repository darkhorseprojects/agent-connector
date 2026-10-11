# Agent Connector

Connector routes authenticated Discord requests to Portable Agents programs. It owns credentials, scoped HTTP grants,
reply attachment, durable request/delivery records and Discord rendering. Zinc owns inference, worlds, execution and
summarization.

## Install and build

Use Deno, Janet 1.42+, Jpm and sibling checkouts of `agent-connector`, `portable-agents` and `zinc`. The Deno manifest
intentionally uses the sibling PA SDK; it does not resolve an older published API.

```sh
cd ../portable-agents
jpm install
cd ../zinc
jpm deps
cd ../agent-connector
deno task check
deno task test
deno task compile
```

Compilation packages the native Janet Discord document. Install the current `agent` CLI on the runtime PATH. PA uses
ordinary Janet subprocesses; Connector does not embed Lua or Janet.

Place `ac.yaml` in the selected deployment directory. Run `dist/agc connect DIRECTORY` to register the bot and store its
credential, `dist/agc check DIRECTORY` to validate policies, then `dist/agc run DIRECTORY`. OpenRouter credentials use
`dist/agc login openrouter` and `dist/agc auth status`. Do not expose bot/provider tokens to generated code.

## Configuration version 3

See Zinc's [`ac.yaml`](../zinc/ac.yaml) for a complete three-policy example. Policy directories and source paths
describe deployed packages, not arbitrary caller-supplied paths.

Every policy requires explicit PA `limits`: `frameBytes`, `depth`, `inFlight`, `handles`, and `admissionSeconds`.
`dependencies` maps Janet library names to paths. `command` is the program's Janet launcher, including any OS
confinement prefix; `spawn` independently grants an independent-controller launcher. Neither is inferred from generated
requests.

An import specifies the target policy, permitted `members`, optional explicit delegated import names, and a boolean
spawn delegation. The controller retains the full supplied catalog while a child program sees only its authorized
subset. Delegation cannot manufacture new authority. Auxiliary entries without `input` must name their actual file, for
example `src/worker.janet`.

Top-level bounds include `pending_requests`, `lifetime_ms`, `grant_lifetime_ms`, `rpc_bytes`, and `output_messages`. The
grant lifetime must cover accepted independent work; it is bounded and expires by its own timer, not when an observing
Effect Scope ends. Process shutdown or expiration can still revoke authority and leave an ambiguous operation.

Policies with input templates publish slash commands. `${prompt}`, `${images}` and scoped Discord identity/directory
placeholders are expanded by Connector. Only explicitly listed configurable paths are exposed as command parameters.
Zinc reports the schema through `describe`; hyphenated configuration names are supported. Actor templates must isolate
principals according to the deployment's intended sharing rules.

Member, channel and guild maps select authorized policies. Configuration has no version-2 fallback. Requests, routes,
reply parents, policy identity and frozen actor configuration are persisted independently of PA's ephemeral process
handles.

## Delivery and recovery

The current PA SDK exports `Program`, explicit `Import`, `call` and `stream`; no Agent/make wrapper is used. Connector
reads committed Zinc events and immutable terminal results. Reasoning visibility follows Zinc's event policy. Root start
metadata distinguishes recursive branches; final turns and committed results do not duplicate answer content.

Reconnect replay pages through the complete event stream and advances durable cursors. Connector does not ask Zinc to
summarize a delivered response. It preserves the original parent/event attachment and leaves inclusive memory ranges to
Zinc.

Discord sends use a durable delivery ledger. Known delivered effects can be reused; an unknown remote outcome is not
blindly repeated. HTTP authentication, granted channel/principal scope and owned-message checks apply to every Discord
RPC. Model proxy grants similarly narrow authorized providers, model IDs and endpoints. Binding services to loopback is
not a same-user confidentiality boundary; deploy OS confinement and narrow filesystem/network views.

## Validation

`deno task check` covers lint and types. `deno task test` exercises the actual PA SDK → Janet Discord → authenticated
RPC path, owned-message rejection, Zinc event/result rendering, independent grant expiry and version-3 parameter
registration. Tests create dedicated records under `dist/test-*`.

`tools/profile_requests.ts REQUESTS.jsonl` reports persisted Connector latency observations. For isolated Zinc/PA/SQLite
fixture benchmarks use Zinc's `tools/benchmark.py`; these are not live-provider throughput claims.

Operational contracts: [wiki](https://github.com/darkhorseprojects/agent-connector/wiki).
