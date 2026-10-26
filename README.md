# Agent Connector

Connector routes authenticated Discord inquiries to Portable Agents programs. It owns routing, credentials, admission
and delivery; Zinc owns execution, worlds, resource grants and history. Connector expects `inquiry-v1`, not an agent
superclass, socket server or embedded interpreter.

## Build and run

Extract matching Connector, schema-1 PA and Zinc release archives. Put `agc` (`agc.exe` on Windows) and `agent` on PATH;
rename Zinc's directory to `DIRECTORY/runtime`. On Windows keep PA's `janet.dll` and Zinc's `runtime/bin/*.dll` beside
`agent.exe`, retain their licenses, and install the matching Microsoft Visual C++ runtime. On Linux install libcurl and
CA certificates; on macOS run `brew install curl`.

1. Create `DIRECTORY/private`, `DIRECTORY/world`, and an empty `DIRECTORY/world/world.janet`.
2. Copy [examples/zinc.yaml](examples/zinc.yaml), included in the archive, to `DIRECTORY/ac.yaml`.
3. Replace both member IDs and `YOUR_MODEL`; export `OPENROUTER_API_KEY` in the environment that will run Connector.
4. Enable the bot's Message Content intent in the Discord developer portal.
5. Run `agc connect DIRECTORY`, invite the bot, then `agc check DIRECTORY` and `agc run DIRECTORY`.

The example explicitly disables semantic search, so it needs no Cygnet index or reranker. Keep configuration, worlds and
state outside the runtime. Configure a Git author identity before using `save`.

Building from source requires Deno 2.9.7 and matching sibling PA sources: `deno task check`, then `deno task compile`.
Install `dist/agc`; Discord capability subprocesses require the compiled executable, not a source launcher.

`connect` registers commands and stores the token in the platform keyring. `check` discovers the contract; it does not
validate world files, providers or retrieval resources. `run` observes Discord. Errors include codes, stages and
incident IDs; `--debug` and `agc incident ID DIRECTORY --json` include private diagnostic details.

## Configuration

**ac.yaml version is 2.** Programs use `source`, `module`, `entry`, optional `dependencies`, `directory` and
`environment`. Environment values can use `${directory}`, resolved once to the absolute deployment directory.
`transport` holds `frame-bytes` and `admission-seconds`. Set `environment.JANET_PATH` before loading Markdown.

Discord settings are grouped under `discord`: `capability`, `inspect`, `images`, `options` and optional
`execute: {members, config}`. Execute profiles replace whole top-level application fields, disable inference and
delegate text through the agent profile. Only explicitly permitted members can submit Janet directly. Application
`config` remains opaque to Connector.

`discord.options` selects advertised options using slash paths such as `config/chat`, `config/*`, `input/persist`, or
`*`. Expansion is deterministic, overlap is deduplicated, unknown selectors fail, and Discord's 25-option limit is
checked after expansion and across all deployments. Wildcards never expose application settings absent from `describe`.

Assignments live under `routes.members/channels/guilds`. `limits.observation_ms` bounds observation, not accepted
execution; grant expiry is independently anchored to admission. Configuration version 1 is rejected, not translated.
Changed deployment fingerprints do not rebind existing admissions.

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

- Messages and `/agent` interrupt current work here; `/queue add` queues FIFO. `/queue list`, `/queue abort request`,
  and `/abort` manage admissions.
- `/agent` options without a prompt update in-memory member/channel defaults; `/reset` restores YAML settings, not
  history or world files.
- A standalone `janet` fence selects allowlisted direct execution. Historical fences and surrounding prose are never
  evaluated.
- `/save message call` saves the selected call's source with optional branch/merge/push settings; Zinc's grants remain
  authoritative.
- `/views point` downloads recorded memory windows; `/render point` downloads the exact provider request. Both require
  `discord.inspect`, stay ephemeral, and never grant another source namespace.

Presentation splits bounded messages with provenance footers and independently closed code fences. Janet uses Discord's
`clojure` alias. Temporary coordinates are local; compaction shows source membership, not summarizer output. Reranking
stays hidden. Final delivery requires a terminal result, EOF and successful worker exit; stderr is drained without
buffering an entire log.

## Recovery and platform requirements

Admissions, replacement ordering, cancellation and delivery receipts survive restart. Replacement waits for application
cancellation acknowledgment, not a closed stream. Passive channel context goes through `record`, never executable turns;
known deliveries are not copied back into history.

Presentation and capability sends share an ordered outbox. Expired unsent reservations can be reclaimed; attempted sends
remain uncertain and are not blindly resent. Edits/deletes require request-owned messages; reactions also permit the
inquiry. External mutations are not generally exactly-once.

Nonpersistent bodies/details remain in RAM; only control/order/receipt metadata is retained. Lost temporary input or
outcomes cannot be replayed. Observation cancellation does not kill accepted workers or extend deadlines/grants.

Native releases target Ubuntu 24.04/glibc, macOS 15 and Windows 11 on x86-64 and ARM64; they are not musl builds. Supply
PATH/module/native library locations. Linux credentials require a Secret Service session. Unix modes are not Windows ACL
isolation. The systemd/launchd examples leave workers alive; Windows job/Task Scheduler termination can still kill
descendants. Ctrl+C stops Connector, not application work; use `/abort` for cancellation.

Package version is 0.2.0. Wire, presentation and `.agc/requests.db` schemas remain at version 1. Preserve incompatible
ledgers and provision fresh deployments explicitly; there is no migration or configuration compatibility mode.
