# Agent Connector

Connector routes authenticated Discord inquiries to Portable Agents programs. It owns routing, credentials, admission
and delivery; Zinc owns execution, worlds, resource grants and history. Connector expects `inquiry-v1`, not an agent
superclass, socket server or embedded interpreter.

## Build and run

Use Deno 2.9.7 and matching sibling Portable Agents sources:

```sh
deno task check
deno task compile
agc connect DIRECTORY
agc check DIRECTORY
agc run DIRECTORY
agc incident ID DIRECTORY --json
```

Install compiled `dist/agc` (`agc.exe` on Windows) and schema-1 `agent` separately. Discord capability subprocesses
require compiled `agc`; source execution is not an alternate launcher. Extract Zinc's matching runtime as
`DIRECTORY/runtime`, with libraries in `runtime/lib`. Keep configuration/worlds/state outside it. See
[examples/zinc.yaml](examples/zinc.yaml).

`connect` creates configuration, registers commands and stores the bot token in the platform keyring. `check` discovers
the application contract. `run` observes Discord. Errors include codes, stages and incident IDs; `--debug` and incident
`--json` include private diagnostic details. Credentials and capability scopes are not presentation metadata.

## Configuration

**ac.yaml version is 2.** Programs use `source`, `module`, `entry`, optional `dependencies`, `directory` and
`environment`. `transport` holds `frame-bytes` and `admission-seconds`. Set `environment.JANET_PATH` before loading
Markdown.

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

CI builds Linux, macOS and Windows on x86-64 and ARM64. Supply PATH/module/native library locations. Linux credentials
require a Secret Service session. Unix modes are not Windows ACL isolation. The systemd/launchd examples leave workers
alive; Windows job/Task Scheduler termination can still kill descendants. Ctrl+C stops Connector, not application work;
use `/abort` for cancellation.

Package version is 0.2.0. Wire, presentation and `.agc/requests.db` schemas remain at version 1. Preserve incompatible
ledgers and provision fresh deployments explicitly; there is no migration or configuration compatibility mode.
