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
agc incident ID [DIRECTORY]
```

`connect` registers commands and stores bot credentials in the platform keyring. `check` discovers the configured
application's inquiry contract and validates deployments. `run` observes the Discord gateway. See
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
- `/save` is published when a human profile exists. It requires the ID of the call whose world should be saved;
  branch/merge/push settings remain optional. It passes a quoted call to the application's normal interface. The
  application enforces the save grant; Connector does not host a Git program.

User allowlists are independent of routing. Connector selects a human profile only for authenticated permitted callers.
Discovery's `profile.field` receives the normal application profile; its optional `profile.inference` names the field
that human profiles must disable. Zinc handles human `self` requests internally under agent permissions.

## Queue and catch-up

```text
normal input -> durable admission -> interrupt/acknowledge -> execute/observe
/queue add   -> durable FIFO      -> execute after current work
missed text  -> bounded context   -> next live inquiry only
```

Before a new turn, Connector reads a bounded recent window of its authorized source channel and records context through
the application’s non-triggering `record` export. Observing history is independent of mention/response routing;
historical Janet fences never enter the live classifier. Known application records and owned deliveries are not copied
again. The source cursor advances only after storage acknowledgement. A fresh source baselines at the current channel
head rather than backfilling pre-reset messages. There is no separate conversational catch-up queue, prompt-prefix
builder or in-memory live-message buffer.

A restart reattaches accepted work by its existing request key. It does not turn missed messages into new inquiries.
Reattachment skips new history intake and retains the original application snapshot.

Interrupting admissions atomically store direct replacement edges. Queue readiness and context intake use the execution
channel, including created threads, and derive predecessor ancestry from those edges. Application abort acknowledgement
is required before the replacement starts; closing an observer is not that acknowledgement. Abort controls bypass
occupied observation slots and run independently of a retiring observer's cleanup. Unconfirmed interruption blocks
replacement rather than claiming the old work stopped. Superseded inputs not confirmed in application history become
context for a replacement text inquiry, not executable turns.

Known request failures are terminal queue facts. They release their lane; new requests can proceed. An explicitly
requested cancellation still finishes if failure races with it. History and incidents are retained. Observer deadlines
record detachment, not automatic work replay. Durable observation reattaches by the same request key and frozen
deployment; the application owns saved-event replay and rejects failed/uncertain/cancelled/expired execution.
Nonpersistent input stays in RAM, not the ledger. Only control metadata and delivery receipts are retained; temporary
content is excluded from later history intake across members, including temporary child output. A restart queries status
without replaying or reattaching temporary work. Provider/Discord logs and explicit external effects remain outside that
guarantee.

## Provided libraries

The agent source owns interface declarations. Profiles grant access through their application's configuration; Connector
has no separate capability catalog or `provided` schema marker. For Zinc:

```yaml
config:
  capabilities:
    memory/expand: {}
    discord: "${discord.capability}"
```

`discord: true` makes the descriptor available as `${discord.capability}`; placing it in the profile grants its
functions. Custom descriptors use absolute module paths, such as `${directory}/example.janet`, and private
configuration.

Connector's Discord library exports documented functions such as:

```janet
(discord/context)
(discord/create-message "hello")
```

Zinc derives direct bindings and instructions from source docstrings. No import is needed. Provided functions execute
outside the world with private `(dyn :capability/config)` configuration, using the same invocation path as built-ins.

The libraries call the compiled executable through private stdin/stdout. Connector persists scoped authority in its
existing ledger:

```text
Janet proxy -> agc capability DIRECTORY discord/model -> provider HTTPS
```

`capability` is an internal one-shot executable command, not a listener. Scope references are sent privately, not on
command lines. It verifies application identity, current routing/deployment, absolute expiry, cancellation, model bounds
and message ownership. Bot/provider credentials remain keyring-owned. Accepted execution does not depend on a live
gateway's in-memory grant registry.

OpenRouter transports retain a bounded catalog snapshot per scope and modality and filter it to granted models. Zinc and
the provider own model capacity accounting; Connector enforces endpoints, model grants and byte bounds. They request and
return complete JSON responses; the private executable protocol has one outcome, not chunk frames. The application uses
the provided generic transport library, not a loopback gateway URL. Install matching Connector libraries and Zinc
sources together. Embedded proxy libraries materialize only inside the deployment's `.agc/libraries` directory.

## Configuration

Connector requires discovery to advertise `contract: inquiry-v3`, with defaults for exposed parameters. It does not
interpret the application's full schema. Inputs are one frozen
`{text|code, images?, request, author, at, ...input options}` envelope. Connector supplies the authenticated member ID
and original Discord occurrence time, not ledger ingestion time; options cannot override them. Raw/non-durable targets
and templated input remapping are unsupported; PA itself still accepts opaque bytes.

A deployment may supply an explicit environment, such as `JANET_PATH` for a nonstandard module tree. `user.config`
overrides whole top-level configuration fields. An explicit user capability map replaces the agent's map; it does not
silently inherit grants. Omitted fields retain the agent defaults.

Version 1 declares deployments in `agents` and authenticated assignments in `policies.members/channels/guilds`. Programs
explicitly select `sourceDir`, `entryModule`, `entry`, dependencies and optional trusted Janet launcher arguments. PA
limits are frame bytes and admission time; matching PA protocol-2 binaries and SDKs are required.

`lifetime_ms` bounds observation; `grant_lifetime_ms` is anchored to admission. Neither changing defaults nor increasing
the configured grant lifetime extends existing authority. `stop_ms` bounds cooperative abort observation. SDK cleanup
closes observation pipes rather than killing accepted process trees.

The CLI retains default SIGINT/SIGTERM termination: Ctrl+C stops Connector immediately, not accepted application work or
the independently launched model server. It is not `/abort` and does not acknowledge application cancellation. Protect
independent executors from process-tree/cgroup termination when configuring a supervisor.

Deployment identity freezes static program/settings/profile/capability definitions. Runtime files still require an
invoker-protected immutable view. Changed deployment definitions stop automatic execution/reattachment.

## Delivery and safety

Complete model rounds render as they arrive: quoted reasoning, fenced source/results, refusal/truncation/filter status,
structured content and auxiliary outcomes. Connector packs complete Markdown blocks rather than cutting through inline
code, links or formatting spans. Oversized blocks and code containing triple backticks are delivered as UTF-8
attachments instead of being split into broken Markdown. Provenance labels are bounded and escaped for display; full
values remain in the application records. Attachment intents and acknowledgments follow the same delivery rules as
inline messages. Parallel selves are included. Every delivered item carries its ID, author, occurrence timestamp and
source/ref/revision footer. Temporary IDs and delivery keys are execution-qualified; temporary content is never written
into delivery intents. Zinc owns display bodies; Connector handles generic presentation envelopes and Discord framing.
Terminal output retains semantic results and coordinates; only emitted display bodies deliver answers. Ledger
acknowledgments prevent a repeated answer. Reattachment replays committed pages while reusing durable delivery
acknowledgments.

Application presentation and Discord capability sends share atomic reservations, quotas and acknowledgments. Capability
bodies remain metadata-only; temporary presentation is also excluded from passive history. A send intent without
acknowledgment is ambiguous and is not blindly resent. Arbitrary capability mutations have no general exactly-once
guarantee; inspect receipts before deliberate repetition. Controlled observer cleanup stops new sends and waits for
in-flight delivery to settle. Process termination, including CLI Ctrl+C, can leave a send intent without
acknowledgement; it must remain ambiguous rather than being automatically resent.

Private `.agc/requests.db` owns admissions, scopes, lifecycle diagnostics and delivery receipts.
`agc incident ID DIRECTORY` reads failure/detachment details from that deployment ledger. Historical operator JSONL logs
are not deleted, but new failures have one canonical receipt rather than a second log writer. Autocomplete failures are
reported to stderr. Zinc owns conversation/history records, world files and retrieval assets separately. Both databases
use schema version 1. Stale layouts are rejected; persistent input provenance is enforced by the ledger schema; preserve
those stores and explicitly provision a fresh deployment. There is no migration or synthesized historical timestamp.
Incident details can contain private conversation data. The optional latency profiler remains removed.

The invoker owns OS isolation, aggregate quotas and termination. Protect runtime libraries, credentials, private storage
and Git metadata. A scoped proxy is not protection against arbitrary hostile same-user code with access to its private
files.

Further contracts: [wiki](https://github.com/darkhorseprojects/agent-connector/wiki).
