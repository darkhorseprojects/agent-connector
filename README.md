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

## Work and imports

One live Zinc child is reused per canonical instance directory and configured agent name. Discovery, commands, imports
and work calls use the same connection. Each child receives that deployment's directory, module, environment,
configuration and grants. Connector closes stdin on shutdown, waits up to `stop_ms`, then terminates a child that has
not stopped. It never unrefs children or starts detached execution. Do not run overlapping Connector hosts for the same
deployment/store.

Zinc advertises its import entry and operations in `describe`. Grant another deployment by its actual name:

```yaml
agents:
  writer:
    imports: [research, exa]
```

`research` must be another configured deployment, or a same-named deployment in a granted peer directory. Invoke
`(research request)`, never `(research/self request)`. The normal entry returns a work handle; `research/wait`,
`research/status` and `research/cancel` operate on that handle. There are no generated proxies, additional routers or
wrapper packages.

Cross-instance peers require reciprocal grants, matching persistence, and both code grants for code input. They use the
target's configuration, not the caller's. Temporary delegated work and memory use a host-local RAM session; delegation
cannot turn temporary information into persistent work. Imported work retains its caller reference in Zinc, so
revocation can be checked without a Connector work ledger.

Connector also supplies `discord/context`, `discord/list-messages`, `discord/get-message`, `discord/receipt`, message
creation/edit/deletion and reactions; `exa/search`, `exa/fetch`, `tinyfish/search`, and `tinyfish/fetch`. All go through
the existing owner-held capability endpoint. The process bearer stays in RAM/environment. Every call rechecks the
originating Zinc operation, current configuration, routing, grants and caller authority. Cancellation/revocation
interrupts associated network requests; an external effect may already have occurred.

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
strings. Native Janet and imported-agent operations use the same Zinc implementation. No old summary/expand aliases are
installed.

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
and retained incident snapshots into `discord.json` before removing the old ledger. A delivery's owner identifies its
instance directory, configured name, Zinc store identity, request and Discord context. Preserve
attempted-without-receipt records as attempted; do not reset them to unsent. Snapshot fields are `positions`,
`deliveries` and `incidents`; `src/discord/state.ts` defines their exact shapes. Finish this offline conversion before
starting the new Connector.

Startup refuses an unconverted `.agc/requests.db`; it does not erase positions or read SQL through a compatibility
layer. Old public adapters and the one-call-and-EOF PA lifecycle are replaced, not retained as aliases. Version and
schema numbers are unchanged; deploy the corresponding PA, Zinc and Connector commits together.
