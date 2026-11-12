# Agent Connector

Connector owns Discord transport, routes, credentials, capability imports and live child connections. Zinc owns
admission, queues, scheduling, execution, cancellation, memory and worlds. Portable Agents supplies framing, not another
scheduler or service.

```text
Discord ──► Connector ──PA connection──► Zinc source module
                │                            │
         Discord / Exa / TinyFish       work + memory + worlds
                │                            │
         Discord delivery ◄──committed presentation
```

## Installation

Install Janet, JPM, PA and Zinc independently into the configured system or user module prefix. Zinc installs source,
SQL, instructions and retrieval assets; it is not an executable. Connector starts `janet -t MODULE`, with
`module:
zinc/main` for the installed Zinc package. Set `JANET_PATH` to the configured module prefix when it is not
Janet's runtime default. No runtime searches adjacent checkouts or another application's dependency tree.

Connector's TypeScript dependencies use Deno's normal cache:

```sh
deno task check
deno task compile
```

Install the compiled Connector with your normal OS tools. The executable is Connector, not an agent. Its process
inherits the environment; `environment` can explicitly configure a child. Service environments must include Janet in
`PATH`, any required module path and access to the same user's platform keyring. Linux Secret Service requires the
user's session bus.

**Publication prerequisite:** the PA commit pinned in `deno.json` and Zinc's `project.janet` must be published before a
fresh remote installation. The current pin is `af081d778037aee40332d4db4f5933c63cfda0fe`. Coordinated local development
can use a standard Deno import map containing all `deno.json` imports, replacing only the PA specifier with the local
`sdk/mod.ts`. A command-line import map replaces the config's map; it does not merge it. Install local PA with JPM into
the configured prefix before installing Zinc. Do not substitute the older remote protocol or copy SDKs into
applications.

Copy `examples/zinc.yaml` to the instance's `ac.yaml`, configure providers and routes, then run:

```sh
agc init DIRECTORY
agc connect DIRECTORY
agc run DIRECTORY
```

`agc check DIRECTORY` starts the source module and validates each profile without admitting work. `init` requires a
fresh store and never erases an existing database. `connect` requires a configured YAML; it does not create an empty
deployment. There is no Git-worktree instance factory. Use ordinary directories and the same installed source package
across repos.

## One agent, named profiles

Each `ac.yaml` owns one agent and one durable root `handle`. Owner startup generates and saves a UUIDv4 when absent;
importers require the saved handle and never override it. Initial handle provisioning serializes the YAML document. A
new agent needs a new handle. Preserve the existing handle when moving or renaming an instance.

`config` contains shared application settings. `profiles.NAME` supplies shallow overrides. `profile` selects the default
owner/peer profile. All profiles use the same child, identity and store; they are not agents. `${instance}` is the
canonical directory containing `ac.yaml`; `${directory}` is the configured working repository. Keep writable history
under `${instance}`, separate from installed source and assets. Zinc's installed instructions and assets require no
per-repo copies; `instructions: "${directory}/zinc.md"` explicitly selects repository-owned instructions when desired.

All membership, channel and guild assignments belong in `routes`:

```yaml
routes:
  members:
    "111111111111111111": { profile: assistant, execute: direct }
  channels:
    "222222222222222222":
      profile: assistant
      methods: [get-message, create-message]
    "333333333333333333":
      methods: [get-message]
  guilds: {}
```

Selection precedence is channel, parent channel, member, then guild. Assigned channels accept messages automatically and
open threads; member/guild routes require a mention in guild channels. Only member routes grant direct execution, and
only while their profile matches the selected inquiry profile. `execute` names an inference-disabled profile; its `self`
delegates through the routed inquiry profile. A channel without `profile` grants capability access without enabling
automatic intake. A channel without `methods` grants no capability access. Method grants never inherit from a parent.

`imports.discord` configures the Discord integration: `inspect`, `images` and an explicit list of exposed parameter
names in `options`, such as `[chat, thinking, rounds, persist]`. There are no path selectors or wildcard option lists.
Profiles share the application's command interface; registration uses the default profile's metadata. Each selected
profile's parameter types and numeric ceilings are still enforced locally. `/agent` settings remain
member/profile/channel-local RAM state; `/reset` restores YAML settings without deleting history.

## Imports

Discord, Exa, TinyFish and other agents are imports, not source wrappers. Connector supplies their documentation and
dispatch over the same bidirectional PA connection. Imports are agent-wide; PA does not authenticate a profile on an
outbound capability call. Zinc separately applies each profile's native binding selections and resource grants.
Documentation grants no authority.

```yaml
imports:
  exa: true
  tinyfish: true
  discord:
    images: true
    options: [chat, thinking, persist]
  agents:
    research:
      directory: ../research-instance
      code: false
      temporary: false
```

`research` is a local binding alias, not a required name in the target YAML. The target is another single-agent instance
using its own default profile. It must reciprocally grant the caller's canonical instance directory with the same
persistence mode. Both sides must grant code for code input. `temporary: false` permits persistent requests;
`temporary: true` permits RAM-only requests. Persistence is an explicit admission argument, not inherited implicitly.

Invoke `(research {:text "Review this" :persist true})`, not `research/self`. It returns a work handle;
`research/status` and `research/wait` accept that handle and verify its authenticated author. Peers expose no memory,
queue, cancellation, configuration or recovery interface. One live child is reused per durable handle; conflicting
resolved definitions and overlapping execution hosts are rejected.

Discord capability requests name resources explicitly:

```janet
(discord/add-reaction {:channel "222222222222222222" :message "444444444444444444" :emoji "👋"})
```

`routes.channels.CHANNEL.methods` grants operations. Discord's permissions also apply. Web imports provide `exa/search`,
`exa/fetch`, `tinyfish/search` and `tinyfish/fetch`. Provider-specific request validation belongs to the provider;
Connector enforces binding authorization, fixed endpoints, credentials, cancellation, response limits and timeouts.

## Discord commands

- `/agent`: invoke immediately or change local RAM settings.
- `/queue add`, `/queue list`, `/queue abort`, `/abort`: manage Zinc-owned work.
- `/reset`: restore YAML settings, not history or worlds.
- Standalone Janet blocks: direct execution under the member route's execution profile.
- `/world view`, `/world rewind`, `/views`, `/render`: world and prompt inspection.
- `/memory summarize [start] [end] [text]`: inclusive source range; supplied text is the summary itself, unchanged.
- `/memory expand [point]`: original source records as JSON, without paraphrasing.
- `/memory invalidate [point]`: invalidate the selected summary; omitted point selects the latest applicable summary.

Memory commands require inspection permission. Rewind requires direct execution. Queue capacity and execution
concurrency belong to Zinc, not Connector. Immediate inquiries replace eligible work in their member/profile/channel
lane; queued inquiries and direct scripts retain their distinct behavior.

## Delivery, restart and existing installations

`.agc/discord.json` retains persistent transport positions, threads, delivery attempts/receipts and incidents. Zinc
remains the execution ledger; Connector does not duplicate execution presentation metadata in receipts. Known delivered
message IDs prevent catch-up from ingesting Connector's own output. Temporary state remains in RAM.

Catch-up scans a finite interval after this connection's initial position, bounded by `history-records`. Missed messages
are information, never new requests. Positions advance only after admission. Channel-local drains preserve delivery
order, while channels deliver concurrently. Attempts are saved before dispatch; an attempt without a receipt is
uncertain, not automatically resent. Root completion does not imply delivery completion.

`agc incident ID DIRECTORY [--json]` combines Connector and Zinc diagnostics. `--debug` includes full diagnostic detail.
Shutdown closes stdin, waits `stop_ms`, then kills an unresponsive child. Disconnected calls fail; neither RPCs nor
ambiguous external effects are automatically replayed. Cancelling work cannot undo a dispatched external action.

Discord credentials are keyed by the durable agent handle, not its path. Existing path-keyed installations must run
`agc connect` once after this update. Moving an instance then retains credential lookup, but does not promise permission
continuity: paths, deployment definitions and Zinc's native image ABI still constrain existing work.

Finish or explicitly cancel old work and drain deliveries before updating all three projects. Preserve the database and
handle. Convert the old multi-agent YAML to one agent per file and explicit profiles/routes; no compatibility reader is
provided. Old in-flight execution snapshots do not have named-profile authority and must not be silently resumed.

For installations predating `discord.json`, export persistent positions, known delivery receipts and incidents from the
old Connector ledger first. Preserve attempted-without-receipt records as attempted, and map ownership only from
verified handles. Startup refuses an unconverted `.agc/requests.db`; it never erases retained state. No release or
database schema number is changed.
