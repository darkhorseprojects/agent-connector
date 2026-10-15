# Agent Connector

Connector routes authenticated Discord inquiries to PA programs. It owns routing, credentials, admission, delivery and
externally supplied capability libraries. Zinc owns its world, `self`, execution profiles and private history.

There are no local HTTP capability/model servers, resident startup, Unix sockets, fake agent/Git imports or interpreter
embedding in Connector.

## Build

Use Deno 2.9.7 and sibling PA sources:

```sh
deno task check
deno task compile
```

Install `dist/agc` (`agc.exe` on Windows), the matching native PA `agent`, Janet 1.42+ and PA's Janet sources. Connector
embeds its ordinary Janet proxy libraries, not a Janet interpreter. Sources and native dependencies are provisioned
separately.

## Commands

```sh
agc connect DIRECTORY
agc check DIRECTORY
agc run DIRECTORY
agc login openrouter
agc auth status
agc incident ID
```

`connect` registers commands and stores bot credentials in the platform keyring. `check` discovers the configured
application's schema and validates deployments. `run` observes the Discord gateway. See
[examples/zinc.yaml](examples/zinc.yaml).

`/agent` is flat. Routing selects the deployment; no named-agent subcommands. Only YAML-whitelisted options are
published from discovery metadata.

- A normal message or `/agent` inquiry interrupts current work here, then runs with its frozen options.
- Options without an inquiry change in-memory member/channel defaults.
- `/reset` restores YAML defaults, not history or world state.
- `/queue add` explicitly queues an inquiry without interrupting; queued inquiries retain FIFO order.
- `/queue list` lists waiting/active/detached admissions.
- `/queue abort request` cancels that specific queued or running request.
- `/abort` interrupts current work without submitting an inquiry. Waiting explicit queue entries remain queued and may
  run afterward.
- Both abort forms use the same durable cancellation path; performed effects are not rolled back.
- A standalone Janet fence selects authorized human execution. Bare expressions and prose containing fences remain text.
- `/commit` uses the user's explicit commit permission and passes a quoted call to the application's normal interface;
  Connector does not host a Git program.

User allowlists are independent of routing. Connector selects a human profile only for authenticated permitted callers.
A schema field marked `profile: true` receives the normal application profile; Zinc handles human `self` requests
internally under agent permissions.

## Queue and catch-up

```text
normal input -> durable admission -> interrupt/acknowledge -> execute/observe
/queue add   -> durable FIFO      -> execute after current work
missed text  -> bounded context   -> next live inquiry only
```

Historical messages never enter the inquiry classifier or execution queue. Historical Janet fences do not execute and
historical messages do not create threads. Live messages buffered during reconnect remain live inquiries.

Catch-up scans a bounded recent window for observed/configured channels. Existing admissions are excluded. The context
is atomically frozen into the next text inquiry and consumed there. Failures scanning history are reported and retried
without poisoning the execution queue.

Interrupting admissions atomically record which requests they replace. Application abort acknowledgement is required
before the replacement starts; closing an observer is not that acknowledgement. Abort controls bypass occupied
observation slots and run independently of a retiring observer's cleanup. Unconfirmed interruption blocks replacement
rather than claiming the old work stopped. Superseded inputs not confirmed in application history become context for a
replacement text inquiry, not executable turns.

Known request failures are terminal queue facts. They release their lane; new requests can proceed. An explicitly
requested cancellation still finishes if failure races with it. History and incidents are retained. Observer deadlines
record detachment, not automatic work replay. Durable observation reattaches by the same request key and frozen
deployment; the application owns saved-event replay and rejects failed/uncertain/cancelled/expired execution.
Nonpersistent execution is not automatically replayed.

## Provided libraries

Declare ordinary libraries under `capabilities`, with static module paths and private templated configuration. A schema
field marked `provided: true` receives the effective descriptors. No PA program catalog or function-name/delegation list
is involved.

Connector's Discord library exports documented functions such as:

```janet
(import @discord)
(discord/context)
(discord/create-message "hello")
```

Zinc discovers those bindings/docstrings generically. It has no Connector-specific prompt renderer. Provided functions
execute outside the world with their private configuration.

The libraries call the compiled executable through private stdin/stdout. Connector persists scoped authority in its
existing ledger:

```text
Janet proxy -> agc capability DIRECTORY discord/model -> provider HTTPS
```

`capability` is an internal one-shot executable command, not a listener. Scope references are sent privately, not on
command lines. It verifies application identity, current routing/deployment, absolute expiry, cancellation, model bounds
and message ownership. Bot/provider credentials remain keyring-owned. Accepted execution does not depend on a live
gateway's in-memory grant registry.

OpenRouter transports filter catalogs to granted models and bound requests by advertised capacity. They request and
return complete JSON responses; the private executable protocol has one outcome, not chunk frames. The application uses
the provided generic transport library, not a loopback gateway URL. Install matching Connector libraries and Zinc
sources together.

## Configuration

A deployment may supply an explicit environment, such as `JANET_PATH` for a nonstandard module tree.

Version 1 declares deployments in `agents` and authenticated assignments in `policies.members/channels/guilds`. Programs
explicitly select `sourceDir`, `entryModule`, `entry`, dependencies and optional trusted Janet launcher arguments. PA
limits are frame bytes, JSON depth and admission time.

`lifetime_ms` bounds observation; `grant_lifetime_ms` is anchored to admission. Neither changing defaults nor increasing
the configured grant lifetime extends existing authority. `stop_ms` bounds cooperative abort observation. SDK cleanup
closes observation pipes rather than killing accepted process trees.

The CLI retains default SIGINT/SIGTERM termination: Ctrl+C stops Connector immediately, not accepted application work or
the independently launched model server. It is not `/abort` and does not acknowledge application cancellation. Protect
independent executors from process-tree/cgroup termination when configuring a supervisor.

Deployment identity freezes static program/settings/profile/capability definitions. Runtime files still require an
invoker-protected immutable view. Changed deployment definitions stop automatic execution/reattachment.

## Delivery and safety

Committed events render sequentially: quoted reasoning, fenced source/results, plain answers and compact coordinates.
Terminal output does not repeat an already delivered answer. Reattachment replays committed pages while reusing durable
delivery acknowledgments.

A send intent without acknowledgment is ambiguous and is not blindly resent. Arbitrary capability mutations have no
general exactly-once guarantee; inspect receipts before deliberate repetition. Controlled observer cleanup stops new
sends and waits for in-flight delivery to settle. Process termination, including CLI Ctrl+C, can leave a send intent
without acknowledgement; it must remain ambiguous rather than being automatically resent.

Private `.agc/requests.db` holds admissions, context, scopes and receipts. Zinc's history database, world files and
retrieval index remain separate. Preserve stale development ledgers/databases; no adapters or migrations are provided.
Incident details may contain sensitive conversation/tool data. Request lifecycle timestamps remain in the ledger; the
separate latency profiler and its `profiling` configuration flag have been removed.

The invoker owns OS isolation, aggregate quotas and termination. Protect runtime libraries, credentials, private storage
and Git metadata. A scoped proxy is not protection against arbitrary hostile same-user code with access to its private
files.

Further contracts: [wiki](https://github.com/darkhorseprojects/agent-connector/wiki).
