# Agent Connector

Connector routes authenticated Discord requests to Portable Agents programs. It owns credentials, scoped HTTP grants,
reply attachment, durable request/delivery records and Discord rendering. Zinc owns inference, its resident worlds, work
and summarization. Connector does not host or initialize a Janet REPL.

## Install and build

Use Deno, Janet 1.42+, Jpm and sibling checkouts of `agent-connector`, `portable-agents` and `zinc`. The manifest uses
the sibling PA SDK.

```sh
cd ../portable-agents
jpm install
cd ../zinc
jpm deps
cd ../agent-connector
deno task check
deno task compile
```

Compilation packages the native Janet Discord document. Install `agent` on the runtime PATH. PA uses ordinary Janet
subprocesses; Connector embeds neither Lua nor Janet.

Place `ac.yaml` in the deployment directory. `dist/agc connect DIRECTORY` registers the bot and stores its credential.
`dist/agc check DIRECTORY` validates agents and routing assignments; `dist/agc run DIRECTORY` refreshes commands and
starts the gateway. OpenRouter credentials use `dist/agc login openrouter` and `dist/agc auth status`. Keep credentials
outside generated code's filesystem and environment.

## Configuration version 1

Zinc's [`ac.yaml`](../zinc/ac.yaml) separates `agents` from `policies`. Named agents contain deployment settings, PA
Imports and private application `config`. Policies contain only `members`, `channels` and `guilds` assignment maps
selecting an agent. REPL and Git are inline Imports, never routing policies or slash commands. Earlier configuration
shapes are rejected.

An agent has a PA `program` (`sourceDir`, `entryModule`, optional `dependencies`/`command`) and explicit `limits`:
`frameBytes`, `depth`, `inFlight`, `handles`, `admissionSeconds`. Relative source/dependency paths resolve against its
deployment `directory`. `spawn` grants an independent-controller launcher. Keep controllers and credential-bearing
sources immutable and outside the writable world.

Imports specify their own PA `program`, private `config`, permitted `members` and optional narrower `imports`/`spawn`
delegation. `program: self` inherits the root program and exact effective configuration, including request overrides and
gateway grants; a separate configuration is rejected. Connector materializes ordinary PA descriptors before invocation.

Command arguments expand authenticated `${directory}`, `${application}`, `${policy}`, `${member}` and `${channel}`
values without a shell. `${policy}` identifies the selected routing target. Imported commands share that authenticated
context and deployment directory. Source/dependency paths and Spawn launchers remain static. Registration calls
`describe` without request context; the root launcher must support that call.

Only agents with input templates publish slash commands, and only whitelisted schema paths become parameters. `describe`
supplies complete configuration/input schemas and parameter metadata. A dictionary field marked `grants: true` receives
an invoker-derived name-to-member manifest; Zinc declares `config.imports` for this purpose. Private descriptors and
credentials are not included. Caller overrides are not expanded as credential templates.

Everything inside Zinc configuration is defined by Zinc's schemas. Launch/grant descriptors, Discord
image/options/model-gateway settings, credentials, delivery and request bounds belong to Connector. Top-level bounds are
`pending_requests`, `lifetime_ms`, required `stop_ms`, `grant_lifetime_ms`, `rpc_bytes`, `output_messages`. `stop_ms`
configures process-layer signal escalation for invocation, discovery and autocomplete. `lifetime_ms` bounds each
observation; durable service grants expire relative to the original admission, independently of observation Scope.

Provision worlds and start their confined evaluators before enabling routes. Connector does not create worlds, run
evaluators or commit files. Actor/world/socket templates must reflect intended isolation or deliberate sharing.

## Authority and resident worlds

Zinc's relay retains private task tokens and fresh PA grants outside mutable world code. Its resident evaluator receives
code, public request metadata and a request-scoped effect channel—not the root configuration. Returning from an
evaluation closes that channel; retained definitions cannot retain an expired service grant.

The invoker supplies mounts, sandbox restrictions, process supervision and aggregate limits. Path checks, `jailed`
labels, loopback binding and process separation are not OS confinement. A Git service needs a filesystem view limited to
its selected repository, including protection against mutable-path races. PA workers must share their controller's
loopback namespace; a separate resident evaluator can use its own network namespace and a filesystem Unix socket.

## Delivery and recovery

Connector consumes committed Zinc events and immutable terminal results. Reasoning visibility follows Zinc's policy.
Root start metadata distinguishes recursive branches; final responses and committed results do not duplicate answer
text. Zinc's format-1 results use `context_unit: "token-estimate"` for byte-derived estimates; provider-reported usage
remains separate. Zinc task `retry-policy` metadata is unrelated to Connector's routing policies.

Durable observer timeouts record detachment, release the active observation lane and reattach after a bounded delay
using the same frozen request key. Connector does not implicitly invoke `resume`; recovered pending work stops
reattachment for failed, uncertain, cancelled or expired tasks. Nonpersistent work is not replayed. Reattachment never
extends the original service-grant deadline. Connector tracks application IDs, while the invoker supervises and reaps
bounded OS scopes.

Reconnect replay reads complete paginated events from the beginning and reuses durable delivery acknowledgements.
Channel scan cursors are separate. Connector does not ask Zinc to summarize delivered output. Parent/event attachment is
preserved; Zinc owns inclusive memory ranges.

Rendered replies have an intent/ack delivery ledger. Known deliveries can be reused; unknown outcomes are not blindly
repeated. Arbitrary Discord RPC mutations only record message ownership, not general idempotent effect receipts; inspect
lost responses before repeating those effects. HTTP authentication, granted principal/channel scope and owned-message
checks apply to every RPC. Model proxies narrow providers, exact model IDs and endpoints. No credential-bearing service
may load implementation code from a directory writable by the world.

`tools/profile_requests.ts REQUESTS.jsonl` reports persisted Connector latency observations. `deno task check` performs
formatting, lint and type checks; `deno task compile` builds the executable.

Operational contracts: [wiki](https://github.com/darkhorseprojects/agent-connector/wiki).
