# Agent Connector

Connector routes authenticated Discord requests to Portable Agents programs. It owns credentials, scoped HTTP grants,
reply attachment, durable request/delivery records and Discord rendering. Zinc owns inference, its resident worlds, work
and summarization. Connector does not host or initialize a Janet REPL.

## Install and build

Use Deno and sibling checkouts of `agent-connector` and `portable-agents`. The manifest uses the sibling PA SDK. Install
the matching PA controller and Janet 1.42+ separately for runtime invocation. Zinc is an optional agent package, not a
Connector build dependency.

```sh
cd ../portable-agents
jpm install
cd ../agent-connector
deno task check
deno task compile
```

Connector uses PA's SDK, which launches `agent call`, writes protocol-1 requests and validates streamed events, terminal
framing and process completion. It does not invoke a Zinc CLI. Compilation packages the native Janet Discord document.
Install `agent` from the matching PA checkout on the runtime PATH; an older controller executable is not compatible with
protocol 1. PA uses ordinary Janet subprocesses; Connector embeds neither Lua nor Janet.

Place `ac.yaml` in the deployment directory. `dist/agc connect DIRECTORY` registers the bot and stores its credential.
`dist/agc check DIRECTORY` validates agents and routing assignments; `dist/agc run DIRECTORY` refreshes commands and
starts the gateway. OpenRouter credentials use `dist/agc login openrouter` and `dist/agc auth status`. Keep credentials
outside generated code's filesystem and environment.

## Configuration version 1

The [Zinc deployment example](https://github.com/darkhorseprojects/agent-connector/blob/main/examples/zinc.yaml)
separates `agents` from `policies`. Named agents contain deployment settings, PA Imports and private application
`config`. Policies contain only `members`, `channels` and `guilds` assignment maps selecting an agent. REPL and Git are
inline Imports, never routing policies or slash commands. Earlier configuration shapes are rejected.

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
`describe` without request context; the root launcher must support that call. `program.command` launches a Janet worker;
the PA SDK separately launches the installed `agent` protocol controller.

Only agents with input templates publish slash commands, and only whitelisted schema paths become parameters. `describe`
supplies complete configuration/input schemas and parameter metadata. A dictionary field marked `grants: true` receives
an invoker-derived name-to-member manifest; Zinc declares `config.imports` for this purpose. Private descriptors and
credentials are not included. Caller overrides are not expanded as credential templates. Model autocomplete uses the
same Import materialization as execution, with Discord and independent Spawn withheld and Discord removed from delegated
catalogs. Zinc's `models` entry validates runtime configuration; provision retrieval assets or disable search.

Everything inside Zinc configuration is defined by Zinc's schemas. Launch/grant descriptors, Discord
image/options/model-gateway settings, credentials, delivery and request bounds belong to Connector. Top-level bounds are
`pending_requests`, `lifetime_ms`, required `stop_ms`, `grant_lifetime_ms`, `rpc_bytes`, `output_messages`. `stop_ms`
configures process-layer signal escalation for invocation, discovery and autocomplete. `lifetime_ms` bounds each
observation; durable service grants expire relative to the original admission, independently of observation Scope.

Provision worlds and start their confined evaluators before enabling routes. Connector does not create worlds, run
evaluators or commit files. Actor/world/socket templates must reflect intended isolation or deliberate sharing.

## Discord interaction

`/agent` is flat: routing selects the deployment, then enabled YAML options appear directly. Options with a prompt apply
to that request only. Options without a prompt change your next messages' defaults in this channel/thread; `/agent`
alone shows them and `/reset` restores YAML defaults. These overlays are private, in-memory and clear on restart.
`parent` is invocation-only; `persist` and configuration selections may be sticky. A new response thread inherits the
originating preference snapshot. Already admitted work never changes with these settings.

One complete standalone `janet` backtick fence selects direct `invoke`; bare expressions and prose containing code
remain prompts. Malformed standalone fences fail rather than becoming inference. Direct execution requires an explicit
`user.members` authorization independently of channel routing.

An optional `user` view inherits the normal deployment and overrides application `config`/Imports. Zinc user
configuration sets `inference: false` and uses a separate resident socket. Connector supplies a private `agent` Import,
allowing human `self` calls to invoke the normal deployment without inheriting elevated user grants. User and agent
residents share files, not heaps. Derived manifests and self-Import configurations always match the selected catalog.

`/commit paths:world.janet message:...` uses the user's Git commit grant even if the agent has no commit permission.
Multiple paths are one per line. New files must be staged first. Interrupted commits are never automatically replayed.
The agent's bindings, prompts and autocomplete expose only its own grants. `/queue list` and `/queue abort` remain;
`/queue add` and named `/agent` subcommands are removed.

Output preserves the final Lua-era interface: quoted reasoning, fenced Janet source/results, plain answers and compact
result coordinates. Connector and PA use stable Effect 4.0.3 with matching platform-node. Compiled binaries opt into
corrected Deno request cancellation and use Discord response flags rather than deprecated ephemeral options.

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
extends the persisted service-grant deadline, even if configuration later increases `grant_lifetime_ms`. Admissions
retain a digest of their agent deployment; changed programs, application configuration or grants block automatic
execution and reattachment rather than silently selecting a new Zinc actor/store/world. The digest does not include
implementation-file contents or ephemeral gateway tokens. Connector tracks application IDs, while the invoker supervises
and reaps bounded OS scopes.

The request ledger remains format 1 during development. This schema requires a fresh ledger. Reconcile outstanding work,
stop the old invoker-owned processes, and preserve the old ledger and its sidecars before provisioning a fresh ledger.
Do not automatically reissue its unfinished requests.

Reconnect replay reads complete paginated events from the beginning and reuses durable delivery acknowledgements.
Delivery is sequential within an observation. Detachment stops new sends and settles the in-flight delivery before
releasing its lane; cleanup can finish after the observation deadline. Channel scan cursors are separate. Connector does
not ask Zinc to summarize delivered output. Parent/event attachment is preserved; Zinc owns inclusive memory ranges.

Rendered replies have an intent/ack delivery ledger. Known deliveries can be reused; unknown outcomes are not blindly
repeated. Arbitrary Discord RPC mutations only record message ownership, not general idempotent effect receipts; inspect
lost responses before repeating those effects. HTTP authentication, granted principal/channel scope and owned-message
checks apply to every RPC. Model proxies narrow providers, exact model IDs and endpoints. No credential-bearing service
may load implementation code from a directory writable by the world.

PA tracebacks are diagnostics. Connector retains them for incidents while the SDK validates the terminal frame, EOF and
process status; a traceback alone does not terminate observation or replace the typed terminal error.

`tools/profile_requests.ts REQUESTS.jsonl` reports persisted Connector latency observations. `deno task check` performs
formatting, lint and type checks; `deno task compile` builds the executable.

Operational contracts: [wiki](https://github.com/darkhorseprojects/agent-connector/wiki).
