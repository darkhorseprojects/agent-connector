# Agent Connector

Connector routes authenticated Discord inquiries to Portable Agents programs. It owns routing, credentials, admission
and delivery; Zinc owns execution, worlds, resource grants and history. Connector expects `inquiry-v1`, not an agent
superclass, socket server or embedded interpreter.

## Build and run

Extract matching Connector, schema-1 PA and Zinc release archives. Put `agc` (`agc.exe` on Windows) and `agent` on PATH;
rename Zinc's directory to `DIRECTORY/runtime`. On Windows keep PA's `janet.dll` and Zinc's `runtime/bin/*.dll` beside
`agent.exe`, retain their licenses, and install the matching Microsoft Visual C++ runtime. On Linux install libcurl and
CA certificates; on macOS run `brew install curl`.

1. Create `DIRECTORY/private` and a Git repository at `DIRECTORY/world`; commit an empty `world.janet` there.
2. Copy [examples/zinc.yaml](examples/zinc.yaml), included in the archive, to `DIRECTORY/ac.yaml`.
3. Set member IDs and model IDs (`YOUR_MODEL`, `YOUR_RERANK_MODEL`); export `OPENROUTER_API_KEY` for Connector.
4. Enable the bot's Message Content intent in the Discord developer portal.
5. Run `agc connect DIRECTORY`, invite the bot, then `agc check DIRECTORY` and `agc run DIRECTORY`.

The example enables local memory retrieval. Before running, build its Cygnet index from the verified upstream database:

```sh
python3 DIRECTORY/runtime/tools/cygnet_index.py UPSTREAM_CYGNET_DB DIRECTORY/private/cygnet-v1.db
```

The packaged stopword path is already configured. Set `memory-retrieval: false` to use chronology without retrieval.
Keep configuration, worlds and state outside the runtime. Configure a Git author identity before creating the world.

Building from source requires Deno 2.9.7 and matching sibling PA sources: `deno task check`, then `deno task compile`.
Install `dist/agc`; Discord capability subprocesses require the compiled executable, not a source launcher.

`connect` registers commands and stores the token in the platform keyring. `check` discovers the contract; it does not
validate world files, providers or retrieval resources. `run` observes Discord. Errors include codes, stages and
incident IDs; `--debug` and `agc incident ID DIRECTORY --json` include private diagnostic details.

## Configuration

**ac.yaml version is 1.** Programs use `source`, `module`, `entry`, optional `dependencies`, `directory` and
`environment`. Environment values can use `${directory}`, resolved once to the absolute deployment directory.
`transport` holds `frame-bytes` and `admission-seconds`. Set `environment.JANET_PATH` before loading Markdown.

Discord settings are grouped under `discord`: `capability`, `inspect`, `images`, `options` and optional
`execute: {members, config}`. Execute profiles replace whole top-level application fields, disable inference and
delegate text through the agent profile. Only explicitly permitted members can submit Janet directly. Application
`config` remains opaque to Connector. Zinc binds each history DB to one Git-tracked `world` file; routes sharing that
world and DB share memory. Separate world/DB pairs provide separate histories.

Zinc's `config.chat` and `config.rerank` select `provider:id`; provider `models` lists restrict allowed IDs.
`discord.options` exposes them with `config/chat` and `config/rerank`, or selects fields with `config/*` or `*`.
Selectors expand only fields advertised by `describe`; duplicates are removed, unknown selectors fail, and Discord's
25-option limit applies across deployments. Reranking is unused when `memory-retrieval: false`.

Assignments live under `routes.members/channels/guilds`. `limits.observation_ms` bounds observation, not execution.
Grant expiry is anchored to admission; changed deployment fingerprints do not rebind existing admissions.

`discord.capability: true` supplies `${discord.capability}`. For Zinc:

```yaml
repl:
  bindings: [core/*, self, discord/*]
  modules:
    discord: "${discord.capability}"
```

The materialized Janet library calls `agc capability DIRECTORY` over stdin/stdout, then Discord HTTPS. Authority is
checked against current routing/deployment, application identity, expiry, cancellation, byte limits and message
ownership. Keep trusted modules immutable and outside writable resource roots. Zinc's named filesystem/HTTP/process
grants and provider `token-env` references remain inside application configuration; Connector does not interpret those
grants.

## Discord behavior

- Messages and `/agent` interrupt current work here; `/queue add` queues FIFO by admission without interrupting. Waiting
  queued requests survive replacements. `/queue list`, `/queue abort request`, and `/abort` manage admissions.
- `/agent` options without a prompt update in-memory member/channel defaults; `/reset` restores YAML settings, not
  history or world files.
- A standalone `janet` fence selects allowlisted direct execution. Historical fences and surrounding prose are never
  evaluated.
- `/world view [point]` shows current or historical source in ephemeral `clojure` code blocks. `/world save message`,
  `/world discard`, and `/world switch commit` control the current world without call IDs. Editing requires
  direct-execution authority; viewing requires inspection or direct-execution authority. Switch requires saved/discarded
  changes; saving after rewind forks automatically. `/save` is removed.
- `/views point` downloads recorded memory windows; `/render point` downloads the exact provider request. Both require
  `discord.inspect` and stay ephemeral.

Zinc presents only through stdout records identified by `kind`; return values are not rendered. Completed Discord-sized
splits stream during generation; the unfinished tail waits. Footers retain stable prompt/world coordinates, code fences
stay closed, and Janet uses Discord's `clojure` alias. Temporary coordinates are local; reranking stays hidden. Delivery
completion requires a PA terminal result, EOF and successful worker exit. Early text is provisional; stderr is drained.
Deploy matching 0.2.0 Zinc and Connector. All schemas remain 1. Preserve incompatible databases and provision fresh
stores; there is no migration.

`limits.output_messages` defaults to `0` (unlimited); finite budgets remain supported. Delivery failures after admission
are reported in Discord with an incident ID, even when the output budget is exhausted. A delivered root error is not
repeated. Stderr is not subject to a cumulative per-frame byte limit. Discord history reads return full messages, up to
100 per page.

## Recovery and platform requirements

Admissions, cancellation and delivery receipts survive restart. Failed observations request cancellation before the lane
advances. Failed cancellation pauses the lane until `/abort` or `/queue abort request` succeeds; failure does not prove
the worker stopped. Passive context uses `record`, never executable turns; known deliveries are not copied back into
history.

Presentation and capability sends share receipts, not queued batches. Each message is reserved immediately before
sending; unacknowledged sends are uncertain and never automatically resent. Independent requests do not block one
another's sends. Edits/deletes require request-owned messages; reactions also permit the inquiry. External mutations are
not exactly-once.

Nonpersistent bodies/details remain in RAM; only control/order/receipt metadata is retained. Lost temporary input or
outcomes cannot be replayed. Observation cancellation does not kill accepted workers or extend deadlines/grants.

Native releases target Ubuntu 24.04/glibc, macOS 15 and Windows 11 on x86-64 and ARM64; they are not musl builds. Supply
PATH/module/native library locations. Linux credentials require a Secret Service session. Unix modes are not Windows ACL
isolation. The systemd/launchd examples leave workers alive; Windows job/Task Scheduler termination can still kill
descendants. Ctrl+C stops Connector, not application work; use `/abort` for cancellation.

Package version is 0.2.0. Wire, presentation and `.agc/requests.db` schemas remain at version 1. Preserve incompatible
ledgers and provision fresh deployments explicitly; there is no migration or configuration compatibility mode.
