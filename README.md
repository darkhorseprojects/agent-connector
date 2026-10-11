# Agent Connector

Connector routes authenticated Discord requests to Portable Agents programs. It owns credentials, scoped HTTP grants, reply attachment, durable request/delivery records and Discord rendering. Zinc owns inference, its resident worlds, work and summarization. Connector does not host or initialize a Janet REPL.

## Install and build

Use Deno, Janet 1.42+, Jpm and sibling checkouts of `agent-connector`, `portable-agents` and `zinc`. The manifest uses the sibling PA SDK.

```sh
cd ../portable-agents
jpm install
cd ../zinc
jpm deps
cd ../agent-connector
deno task check
deno task compile
```

Compilation packages the native Janet Discord document. Install `agent` on the runtime PATH. PA uses ordinary Janet subprocesses; Connector embeds neither Lua nor Janet.

Place `ac.yaml` in the deployment directory. `dist/agc connect DIRECTORY` registers the bot and stores its credential. `dist/agc check DIRECTORY` validates policies; `dist/agc run DIRECTORY` refreshes commands and starts the gateway. OpenRouter credentials use `dist/agc login openrouter` and `dist/agc auth status`. Keep credentials outside generated code's filesystem and environment.

## Configuration version 3

Zinc's [`ac.yaml`](../zinc/ac.yaml) supplies engine, evaluator-relay and optional Git policies. Provision each selected world and start its confined resident evaluator before enabling its routes. Connector does not create world directories, start those evaluators, commit files or activate code revisions.

Policy source paths identify deployed packages. Keep credential-bearing controllers and tools immutable, even if a world contains an editable copy of its agent.

Every policy requires PA `limits`: `frameBytes`, `depth`, `inFlight`, `handles`, `admissionSeconds`. `dependencies` maps Janet names to paths. `command` is a Janet launcher argument array; `spawn` separately grants an independent-controller launcher. Neither is inferred from generated code.

At request time, `command` arguments expand authenticated context placeholders such as `${directory}`, `${application}`, `${policy}`, `${member}` and `${channel}`. Imported commands use the target policy's directory/name. Arguments are not passed through a shell. Source/dependency paths and Spawn launchers remain static. Registration calls `describe` without a request context, so input-policy launchers must also work in that context.

An Import specifies its target policy, allowed `members`, optional delegated Import names and a boolean Spawn delegation. The controller keeps the full catalog while each program sees only its permitted subset. Auxiliary policies without `input` must name an actual file, such as `src/repl.janet` or `src/git.janet`.

Top-level bounds are `pending_requests`, `lifetime_ms`, `grant_lifetime_ms`, `rpc_bytes`, `output_messages`. Service grants have independent bounded lifetimes, rather than expiring when an observer's Effect Scope closes. Expiration or shutdown may leave effects uncertain.

Policies with input templates publish slash commands. Prompt, image and authenticated identity placeholders expand in input/configuration. Only explicitly listed schema paths become parameters. Zinc reports its schema/defaults from `zinc.md` through `describe`. Caller overrides are not expanded as credential templates.

Member, channel and guild maps select authorized policies. Actor/world/socket templates must reflect intended sharing. The example selects a distinct world by application/member/channel; intentional collaboration requires an explicitly shared world. Configuration has no version-2 fallback.

## Authority and resident worlds

Zinc's relay retains private task tokens and fresh PA grants outside mutable world code. Its resident evaluator receives code, public request metadata and a request-scoped effect channel—not the root configuration. Returning from an evaluation closes that channel; retained definitions cannot retain an expired service grant.

The invoker supplies mounts, sandbox restrictions, process supervision and aggregate limits. Path checks, `jailed` labels, loopback binding and process separation are not OS confinement. A Git service needs a filesystem view limited to its selected repository, including protection against mutable-path races. PA workers must share their controller's loopback namespace; a separate resident evaluator can use its own network namespace and a filesystem Unix socket.

## Delivery and recovery

Connector consumes committed Zinc events and immutable terminal results. Reasoning visibility follows Zinc's policy. Root start metadata distinguishes recursive branches; final responses and committed results do not duplicate answer text.

Reconnect replay reads complete paginated events and advances Connector-owned durable cursors. Connector does not ask Zinc to summarize delivered output. Parent/event attachment is preserved; Zinc owns inclusive memory ranges.

Discord effects have a durable delivery ledger. Known delivered results can be reused; unknown outcomes are not blindly repeated. HTTP authentication, granted principal/channel scope and owned-message checks apply to every RPC. Model proxies narrow providers, exact model IDs and endpoints. No credential-bearing service may load implementation code from a directory writable by the world.

`tools/profile_requests.ts REQUESTS.jsonl` reports persisted Connector latency observations. `deno task check` performs formatting, lint and type checks; `deno task compile` builds the executable.

Operational contracts: [wiki](https://github.com/darkhorseprojects/agent-connector/wiki).
