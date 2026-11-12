# Agent Connector

Connector owns Discord routing, credentials, capability imports, live child connections and Discord delivery. Zinc owns
admission, queued/ready work, scheduling, invocation, cancellation and execution history. Portable Agents supplies
framing, not another scheduler or service.

```text
Discord commands/messages ──► Connector ──PA connection──► Zinc
                                │                         │
                         Discord / Exa / TinyFish    work + memory + worlds
                                │                         │
                         Discord delivery ◄──committed presentation

agent ──existing capability import──► configured deployment name ──► same live Zinc
```

## Installation

Install Connector separately from PA and Zinc. Deno installs Connector's dependencies into its normal platform package
cache; the compiled executable bundles its TypeScript dependencies. Janet, JPM and Zinc are provisioned separately. PA
is a normal independently installed Janet package, not copied from Connector or Zinc.

The PA dependency is pinned to its matching Git commit. Push that PA commit before fetching/building dependent source
checkouts. For coordinated local development, Deno's standard `--import-map` option can point the PA specifier at the
local SDK checkout; installed builds do not require adjacent repositories.

```sh
deno task check
deno task compile
```

Use Deno's normal executable installation location (`deno install --global` or its configured root), or install the
compiled executable with your OS packaging tools. There is no Connector Janet package, adapter installation, versioned
executable-relative library directory or custom installer. Discord, TinyFish and Exa are capability imports, supplied
directly by Connector. Agents do not install Janet wrapper files for them.

JPM's configured module path supplies Zinc's Janet dependencies. Connector inherits the configured environment;
`environment` can set the deployment's environment explicitly. Do not point agents at another application's private
dependency tree.

Copy `examples/zinc.yaml` to the instance's `ac.yaml`, configure models and grants, then run:

```sh
agc init DIRECTORY
agc connect DIRECTORY
agc run DIRECTORY
```

`agc check DIRECTORY` validates source discovery without starting work. `agc create NAME --from INSTANCE` creates a
detached Git worktree from committed source, without credentials, state or peer grants. Its default parent directory is
the platform application-data directory's `agents` directory: XDG data on Linux, `~/Library/Application Support` on
macOS, and `%LOCALAPPDATA%` on Windows. Connector's shared local data, including its Codex refresh lock, uses the
adjacent `agc` directory. Credentials remain in the platform keyring.

Each `agents.NAME.handle` in the agent's own `ac.yaml` is authoritative. Owner startup saves a UUIDv4 once when absent;
imports require the saved definition and never generate or override its handle. Creating a new instance generates a new
handle. Renaming or moving an existing agent retains it. Conflicting resolved definitions are rejected. Handles identify
authors and persisted ownership, not credentials or automatic permission continuity. Users retain authenticated provider
identities. Paths, configured names, revisions, store IDs and work references remain separate.

## Work and imports

One live Zinc child is reused per resolved durable agent handle. Discovery, commands, imports and work calls use the
same connection. Each child receives that deployment's directory, module, environment, configuration and grants.
Connector closes stdin on shutdown, waits up to `stop_ms`, then terminates a child that has not stopped. It never unrefs
children or starts detached execution. Do not run overlapping Connector hosts for the same deployment/store.

Owner-only discovery supplies Discord command metadata, not export advertisements. Grant another deployment by its
actual name:

```yaml
agents:
  writer:
    imports: [research, exa]
```

`research` must be another configured deployment, or a same-named deployment in a granted peer directory. Invoke
`(research {:text "Review this" :persist true})`, never `(research/self request)`. The entry returns an admission
handle; `research/status` and `research/wait` accept it. The peer dispatcher registers only `self`, `status` and `wait`.
Memory, queues, cancellation, diagnostics, configuration and recovery remain on separate authorized owner/local
dispatch. There are no generated proxies or wrapper packages.

Cross-instance peers require reciprocal grants, explicitly permitted persistence, and both code grants for code input.
They use the target's own configuration. Persistence is an explicit admission argument, not inherited from a hidden
source operation. Temporary target work stays in that host's RAM and disappears with it. Work ownership uses the
preserved authenticated caller and still requires current grants; no Connector execution ledger or cross-process
continuation guarantee is introduced.

Connector supplies Discord message/history/reaction bindings, `exa/search`, `exa/fetch`, `tinyfish/search` and
`tinyfish/fetch` over the same bidirectional PA connection. PA codecs validate flat call-envelope import documentation;
Connector keeps routes and checks current caller, binding and resource grants independently. Zinc applies its local
binding selections and native grants. Documentation grants no authority. There is no second HTTP protocol, bearer, Janet
adapter, generic invocation context or originating Zinc operation lookup.

Discord requests identify resources explicitly, for example:

```janet
(discord/add-reaction {:channel "123456789012345678" :message "234567890123456789" :emoji "👋"})
```

Configure `discord.channels` as channel IDs mapped to allowed methods such as `get-message`, `create-message` and
`add-reaction`. All Discord bindings take one request object with `channel`; message operations also require `message`,
creation/editing require `text`, and reactions require `emoji`. Listing accepts optional `limit` and `before`. Connector
selects credentials locally. Channel/action grants and Discord's own permissions authorize access, not a Zinc request's
identity. There is no implicit context or operation-receipt binding.

Zinc retains effect attempts, cancellation fences and recovery evidence. Connector aborts network requests on connection
loss, shutdown or provider timeout; cancelling Zinc work does not guarantee cancellation of an external action already
dispatched. Unknown external outcomes require verification, not automatic retry.

## Discord interface

- `/agent`: invoke now, or change this member/channel's RAM settings.
- `/queue add`: queue actionable work without replacing the current inquiry.
- `/queue list`, `/queue abort`, `/abort`: query or cancel Zinc-owned work.
- `/reset`: clear RAM settings, not history or worlds.
- Standalone Janet blocks: independent direct execution under configured membership and an inference-disabled profile.
- `/world view`, `/world rewind`, `/views`, `/render`: existing world and prompt inspection.
- `/memory summarize [start] [end] [text]`: inclusive source range; supplied text is the summary itself, unchanged.
  Omitted text uses the configured summary model.
- `/memory expand [point]`: original source records, without paraphrasing or rendering decorations.
- `/memory invalidate [point]`: invalidate the associated summary. Omitted point selects the latest summary.

Memory commands require the configured inspection grant. Expansion is returned as JSON preserving individual source
strings. Locally granted native Janet and owner commands use the same Zinc implementation. Imported agents have no
memory interface. No old summary/expand aliases are installed.

Queue capacity is Zinc's `pending-requests`; execution concurrency is Zinc's `parallel`. Connector no longer owns
`concurrency` or `limits.pending_requests`. Immediate inquiries replace eligible current inquiries in the same lane;
queued inquiries and direct scripts keep their distinct behavior. Zinc fences late source positions across persistent
and temporary work while their host is alive.

## Catch-up and delivery

Catch-up snapshots a finite upper message position, then processes only messages after the known lower position and at
or before that snapshot. Intake never searches before this Connector connection's initial position. This permits bounded
reconnect catch-up without reconstructing lost temporary sessions from older Discord history. A missing position
establishes a baseline; it does not authorize unrestricted historical recovery.

`history-records` bounds the whole scanned interval. A larger gap fails without advancing its position. Missed messages
are appended as non-actionable information, never queued as requests. Positions advance only after successful admission.
Temporary catch-up positions, source metadata, delivery receipts and diagnostics stay in RAM. Existing persistent
transport positions are retained where applicable. Explicit authorized Discord history imports remain available
independently of automatic catch-up.

Connector has no SQL stores. `.agc/discord.json` holds only persistent Discord positions, thread/delivery attempts,
receipts, provenance and transport diagnostics. Writes replace an ordinary JSON snapshot; there is no journal,
checkpointing system or execution ledger. Temporary records are excluded from every snapshot.

Channel-local delivery drains preserve staging order; channels deliver concurrently. Creation attempts are recorded
before REST dispatch. A known receipt prevents duplicate delivery. An attempt without a receipt is uncertain, not
silently resent. Root completion is not Discord delivery completion. Source, reasoning, intentional output, failures and
world notices retain their existing rendering and provenance; machine-valued agent results remain in Zinc history.

`agc incident ID DIRECTORY [--json]` combines retained Connector transport/delivery diagnostics and Zinc diagnostics. A
disconnected host fails pending calls. A later invocation may open a new child; explicitly persistent work resumes from
Zinc's committed evidence. Lost temporary sessions cannot be reattached or recreated from disk. No transport call or
ambiguous external effect is automatically replayed.

## Existing installations

Stop intake, finish or explicitly cancel old work, and drain deliveries before this coordinated update. Preserve the
Zinc database and identity. Export the old Connector ledger's persistent `cursors`, known `deliveries`, delivery errors
and retained incident snapshots into `discord.json` before removing the old ledger. A delivery's owner retains the
emitting agent's durable `handle`, Zinc `store`, `request` and Discord `context`, not its location or configured name.
Provision handles first, then convert old delivery owners and `observe:NAME:STORE` positions using verified owned
definitions. Historical bot IDs and ambiguous `self` authors must not be blindly relabeled. Preserve
attempted-without-receipt records as attempted; do not reset them to unsent. Snapshot fields are `positions`,
`deliveries` and `incidents`; `src/discord/state.ts` defines their exact shapes. Finish this offline conversion before
starting the new Connector.

Startup refuses an unconverted `.agc/requests.db`; it does not erase positions or read SQL through a compatibility
layer. Old public adapters and the one-call-and-EOF PA lifecycle are replaced, not retained as aliases. Version and
schema numbers are unchanged; deploy the corresponding PA, Zinc and Connector commits together.
